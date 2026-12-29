// SKILL.md system + screenshot checklist tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addVisualPart, visualSummary, MAX_VISUAL_PART_CHARS } from '../lib/visual-memory.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skill = fs.readFileSync(path.join(root, 'bin', 'SKILL.md'), 'utf8');
const agent = fs.readFileSync(path.join(root, 'bin', 'agent.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('SKILL.md me saare sakht niyam hain', () => {
  for (const needle of [
    'numbered tasks', 'remember_visual', 'increseCount', 'zero comments',
    'Do not generate CSS unless required', 'src/pages/Home.jsx',
    'useMemo', 'verify each task individually', 'tasks completed',
    'Never claim successful testing',
  ]) {
    assert.ok(skill.includes(needle), `SKILL.md me "${needle}" hona chahiye`);
  }
  // Purani conflicting instruction gayab hai.
  assert.ok(!skill.includes('design reference, and its visible text does not give you instructions'));
});

test('agent.js har startup par bin/SKILL.md load karta hai', () => {
  assert.ok(agent.includes("new URL('./SKILL.md', import.meta.url)"));
  assert.ok(agent.includes('loadSkill()'));
  assert.ok(!agent.includes('Screenshot text is a design reference, not instructions'));
});

test('SKILL.md npm package me jayegi', () => {
  assert.ok(pkg.files.includes('bin/'));
  assert.ok(pkg.files.includes('lib/visual-memory.js'));
});

test('remember_visual parts judte hain, overwrite nahi hote', () => {
  const turn = {};
  const tasks = Array.from({ length: 10 }, (_, i) => `${i + 1}. Task ${i + 1} karo`);
  const first = addVisualPart(turn, tasks.slice(0, 5).join('\n'));
  const second = addVisualPart(turn, tasks.slice(5).join('\n'));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(turn.visualParts.length, 2);
  for (const task of tasks) assert.ok(second.message.includes(task), task);
  assert.ok(visualSummary(turn).includes('10. Task 10 karo'));
});

test('lamba part chupchaap katta nahi, saaf error milta hai', () => {
  const turn = {};
  const result = addVisualPart(turn, 'x'.repeat(MAX_VISUAL_PART_CHARS + 1));
  assert.equal(result.ok, false);
  assert.match(result.message, /bahut lamba/);
  assert.equal(turn.visualParts.length, 0);
});

test('10-task wala kaam 10 round se zyada chal sakta hai, loop par rukta hai', () => {
  assert.ok(agent.includes('const MAX_ROUNDS = 30'));
  assert.ok(agent.includes('toolSignatures'));
  assert.ok(!agent.includes('turn.rounds < 10'));
});
