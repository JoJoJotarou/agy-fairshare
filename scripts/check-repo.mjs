#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.wrangler', '.git', '.agents']);
const STALE_V1_TERMS = ['HMAC', 'EWMA', '触发器', '24~36', 'source_root_id', 'is_cron'];

function validatePlugin() {
  const pjPath = path.join(REPO_ROOT, 'plugin', 'plugin.json');
  const hjPath = path.join(REPO_ROOT, 'plugin', 'hooks.json');
  const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));

  for (const key of ['name', 'version', 'description']) {
    assert(typeof pj[key] === 'string' && pj[key].trim().length > 0, `plugin.json: missing ${key}`);
  }
  assert(!('hooks' in pj), 'plugin.json: hooks must be declared in plugin/hooks.json');

  const hj = JSON.parse(fs.readFileSync(hjPath, 'utf8'));
  assert(hj && typeof hj === 'object' && !Array.isArray(hj) && Object.keys(hj).length >= 1, 'hooks.json: expected non-empty object');

  let foundPre = false;
  for (const [hookName, spec] of Object.entries(hj)) {
    assert(spec && typeof spec === 'object' && !Array.isArray(spec), `hooks.json.${hookName}: expected object`);
    const preList = spec.PreInvocation;
    if (preList === undefined) continue;
    assert(Array.isArray(preList) && preList.length >= 1, `hooks.json.${hookName}.PreInvocation: expected non-empty array`);
    for (let idx = 0; idx < preList.length; idx++) {
      const h = preList[idx];
      const ctx = `hooks.json.${hookName}.PreInvocation[${idx}]`;
      assert(h && typeof h === 'object' && !Array.isArray(h), `${ctx}: expected object`);
      assert(!('hooks' in h) && !('matcher' in h), `${ctx}: must use flat handler objects`);
      assert((h.type ?? 'command') === 'command', `${ctx}: unsupported type`);
      assert(typeof h.command === 'string' && h.command.trim().length > 0, `${ctx}: missing command`);
      const cmdPath = path.resolve(REPO_ROOT, 'plugin', h.command.trim().split(/\s+/)[0]);
      assert(fs.existsSync(cmdPath) && fs.statSync(cmdPath).isFile(), `${ctx}: script ${cmdPath} missing`);
      fs.accessSync(cmdPath, fs.constants.X_OK);
      const timeout = h.timeout ?? 30;
      assert(Number.isInteger(timeout) && timeout >= 1 && timeout <= 30, `${ctx}: timeout must be int in [1, 30]`);
      foundPre = true;
    }
  }
  assert(foundPre, 'hooks.json: missing PreInvocation hook handler');
  console.log('OK PLUGIN: plugin/plugin.json and plugin/hooks.json verified');
}

function assertXmlBalanced(xml, fileLabel) {
  const stripped = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  const stack = [];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?>/g;
  let rootCount = 0;
  let match;
  while ((match = tagRe.exec(stripped)) !== null) {
    const [full, closing, name] = match;
    const selfClosing = !closing && full.endsWith('/>');
    if (closing) {
      const top = stack.pop();
      assert(top === name, `${fileLabel}: mismatched closing tag </${name}> (expected </${top ?? 'EOF'}>)`);
    } else {
      if (stack.length === 0) rootCount += 1;
      if (!selfClosing) stack.push(name);
    }
  }
  assert(rootCount === 1 && stack.length === 0, `${fileLabel}: unbalanced SVG/XML tags (unclosed: ${stack.join(', ')})`);
}

function validateSvgs() {
  const assetsDir = path.join(REPO_ROOT, 'docs', 'assets');
  if (!fs.existsSync(assetsDir)) {
    console.log('OK SVG: docs/assets absent, skipped');
    return;
  }
  const svgs = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.svg')).sort();
  if (svgs.length === 0) {
    console.log('OK SVG: 0 SVGs in docs/assets, skipped');
    return;
  }

  for (const name of svgs) {
    const full = path.join(assetsDir, name);
    const txt = fs.readFileSync(full, 'utf8');
    const rel = path.relative(REPO_ROOT, full);
    assertXmlBalanced(txt, rel);
    assert(txt.includes('@keyframes'), `${rel}: missing @keyframes`);
    assert(txt.includes('prefers-color-scheme: dark'), `${rel}: missing dark mode support`);
    assert(txt.includes('prefers-reduced-motion: reduce'), `${rel}: missing reduced motion support`);
    assert(!txt.toLowerCase().includes('<script'), `${rel}: forbidden <script>`);
    assert(!txt.toLowerCase().includes('<animate'), `${rel}: forbidden SMIL <animate>`);
    for (const stale of STALE_V1_TERMS) {
      assert(!txt.includes(stale), `${rel}: stale v1 term '${stale}' present`);
    }
    const urls = txt.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    const badUrls = urls.filter((u) => u !== 'http://www.w3.org/2000/svg');
    assert(badUrls.length === 0, `${rel}: forbidden external URLs ${badUrls.join(', ')}`);
  }
  console.log(`OK SVG: ${svgs.length} SVGs verified (zero stale v1 terms)`);
}

function collectMarkdownFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdownFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function validateMarkdownLinks() {
  const mdFiles = collectMarkdownFiles(REPO_ROOT).sort();
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  const broken = [];
  for (const md of mdFiles) {
    const content = fs.readFileSync(md, 'utf8');
    const relMd = path.relative(REPO_ROOT, md);
    for (const match of content.matchAll(linkRe)) {
      const target = match[1].trim();
      if (/^(https?:|mailto:|#)/i.test(target)) continue;
      const clean = target.split('#', 1)[0].split('?', 1)[0];
      if (!clean) continue;
      const resolved = path.resolve(path.dirname(md), clean);
      if (!fs.existsSync(resolved)) {
        broken.push(`${relMd} -> ${target}`);
      }
    }
  }
  assert(broken.length === 0, `Broken markdown links:\n  ${broken.join('\n  ')}`);
  console.log(`OK LINKS: ${mdFiles.length} markdown files verified, 0 broken relative links`);
}

try {
  validatePlugin();
  validateSvgs();
  validateMarkdownLinks();
  console.log('ALL REPO CHECKS PASSED');
} catch (err) {
  console.error(`REPO CHECK FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
