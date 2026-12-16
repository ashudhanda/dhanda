import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_CHANGED_LINES = 6;

function requireInside(root, candidate) {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('AI file tools sirf project directory ke andar chal sakte hain.');
  }
  if (relative.split(path.sep).some(part => part.toLowerCase() === '.git')) {
    throw new Error('Git metadata AI file tools se edit nahi kar sakte.');
  }
  return candidate;
}

function projectPath(root, name, writing = false) {
  const target = requireInside(root, path.resolve(root, name));
  if (!writing || fs.lstatSync(target, { throwIfNoEntry: false })) {
    return requireInside(root, fs.realpathSync(target));
  }
  let parent = path.dirname(target);
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
  return requireInside(root, path.join(fs.realpathSync(parent), path.relative(parent, target)));
}

const TREE_SKIP = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage']);

function projectTree(root, dir) {
  const lines = [];
  function visit(folder, depth) {
    const entries = fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (lines.length >= 100) return;
      if (TREE_SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
      const target = path.join(folder, entry.name);
      lines.push(path.relative(root, target).split(path.sep).join('/') + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory() && depth < 3) visit(target, depth + 1);
    }
  }
  visit(dir, 0);
  return lines.join('\n') || '(folder khaali hai)';
}

function fileStat(target) {
  return fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
}

function sameVersion(before, after) {
  if (!before || !after) return before === after;
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(field => before[field] === after[field]);
}

function previewLine(text) {
  const safe = text.slice(0, 140).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ch =>
    '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  return safe + (text.length > 140 ? '…' : '');
}

function previewLines(lines, prefix) {
  const display = lines.slice(0, MAX_CHANGED_LINES).map(line => prefix + previewLine(line));
  const remaining = lines.length - display.length;
  if (remaining > 0) display.push('  … ' + remaining + ' aur lines');
  return display;
}

function writePreview(target, previous, content, existing) {
  const heading = (existing ? 'Overwrite ' : 'Create ') + JSON.stringify(target);
  if (!existing && !content) return heading + '\nEmpty file.';
  const proposed = content ? content.split(/\r?\n/) : [];
  if (previous === null) {
    return [heading, 'Existing file ka text preview available nahi hai. Naye content ka preview', ...previewLines(proposed, '+ ')].join('\n');
  }
  const original = previous ? previous.split(/\r?\n/) : [];
  let start = 0;
  while (start < original.length && start < proposed.length && original[start] === proposed[start]) start++;
  let oldEnd = original.length;
  let newEnd = proposed.length;
  while (oldEnd > start && newEnd > start && original[oldEnd - 1] === proposed[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (oldEnd === start && newEnd === start) {
    return heading + '\nLine endings alag hain.';
  }
  return [heading, '@@ line ' + (start + 1) + ' @@',
    ...previewLines(original.slice(start, oldEnd), '- '),
    ...previewLines(proposed.slice(start, newEnd), '+ ')].join('\n');
}

export async function runLocalTool(name, args, { cwd, approve, confirmWrites = false }) {
  try {
    const root = fs.realpathSync(cwd);
    if (name === 'read_file') {
      const target = projectPath(root, args.path);
      if (!fs.statSync(target).isFile()) throw new Error('Regular file chahiye.');
      return fs.readFileSync(target, 'utf8').slice(0, 8000);
    }
    if (name === 'list_files') return fs.readdirSync(projectPath(root, args.dir || '.')).join('\n');
    if (name === 'project_tree') return projectTree(root, projectPath(root, args.dir || '.'));
    if (name === 'write_file') {
      if (typeof args.content !== 'string') throw new Error('File content text hona chahiye.');
      const target = projectPath(root, args.path, true);
      const before = fileStat(target);
      if (before && !before.isFile()) throw new Error('Regular file chahiye.');
      if (confirmWrites) {
        let previous = before ? null : '';
        if (before && before.size <= BigInt(MAX_PREVIEW_BYTES)) {
          const bytes = fs.readFileSync(target);
          if (!bytes.includes(0)) {
            try { previous = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
            catch { /* binary file */ }
          }
        }
        if (before && previous === args.content) return 'File mein pehle se yahi content hai: ' + args.path;
        if (!await approve(writePreview(path.relative(root, target), previous, args.content, before))) {
          return 'Error: File write approve nahi hui.';
        }
      }
      if (projectPath(root, args.path, true) !== target || !sameVersion(before, fileStat(target))) {
        throw new Error('Preview ke baad file badal gayi. Naya preview approve karo.');
      }
      const parent = path.dirname(target);
      fs.mkdirSync(parent, { recursive: true });
      if (path.relative(parent, fs.realpathSync(parent))) throw new Error('Project folder badal gaya.');
      const temp = path.join(parent, '.dhanda-' + randomUUID() + '.tmp');
      try {
        if (before) fs.accessSync(target, fs.constants.W_OK);
        fs.writeFileSync(temp, args.content, { flag: 'wx', mode: before ? Number(before.mode & 0o777n) : 0o666 });
        if (!sameVersion(before, fileStat(target))) throw new Error('File write se pehle badal gayi.');
        fs.renameSync(temp, target);
      } finally {
        fs.rmSync(temp, { force: true });
      }
      return 'likh diya: ' + args.path;
    }
    if (name === 'run_command') {
      if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('Command text chahiye.');
      if (!await approve('Run shell command\nFolder  ' + JSON.stringify(root) + '\nCommand ' + JSON.stringify(args.command))) return 'Error: Command approve nahi hui.';
      const { stdout, stderr } = await execAsync(args.command, { cwd: root, timeout: 30_000 });
      return (stdout + stderr).slice(0, 8000) || '(koi output nahi)';
    }
    return 'unknown tool';
  } catch (error) {
    return 'Error: ' + error.message;
  }
}
