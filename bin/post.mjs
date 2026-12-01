#!/usr/bin/env node
// post.mjs <linkedin-post-url> [--text-file <file>] [--lang en|he] [--no-video] [--model <alias>]
// Reads a LinkedIn post (or the text you saved to --text-file when the post needs a login), researches it and its
// links, then runs every GitHub repo it mentions through repo2demo. Repos checked before are linked, not re-run.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { findExisting, profilePath, RUNS, upsertRun, APP_ROOT } from '../src/history.mjs';
import { collectLinks, fetchPost, githubRepoOf, researchPost, resolveLink } from '../src/post.mjs';
import { childEnv, emit } from '../src/util.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'text-file': { type: 'string' }, lang: { type: 'string', default: 'en' }, 'no-video': { type: 'boolean', default: false }, model: { type: 'string' } },
});
let url = positionals[0];
if (url && /lnkd\.in\//i.test(url)) {   // short share link → the real post address (without tracking parameters)
  const real = await resolveLink(/^https?:/i.test(url) ? url : `https://${url}`);
  if (/linkedin\.com\//i.test(real)) url = real.split('?')[0];
}
if (!url) { console.error('usage: post.mjs <linkedin-post-url> [--text-file f] [--lang en|he] [--no-video]'); process.exit(1); }

const t0 = Date.now();
const say = (msg, extra = {}) => { console.log(msg); emit('post', { msg, ...extra }); };
const idPart = (url.match(/activity[-:](\d{8,})/) ?? url.match(/(\d{12,})/) ?? [])[1] ?? Date.now().toString(36);
const runDir = (() => { const b = path.join(RUNS, `post__${idPart}`); return existsSync(b) ? `${b}-${Date.now().toString(36)}` : b; })();
const record = { type: 'post', url, createdAt: new Date(t0).toISOString(), status: 'partial', author: null, text: '', links: [], research: null, repoRuns: [] };
const save = () => { mkdirSync(runDir, { recursive: true }); writeFileSync(path.join(runDir, 'post.json'), JSON.stringify({ ...record, durationSec: Math.round((Date.now() - t0) / 1000) }, null, 2)); };

try {
  emit('run', { id: path.basename(runDir), repo: url, kind: 'post' });

  // 1. Read the post
  say('Reading the post');
  let post = { text: '', author: null, links: [], blocked: true };
  if (values['text-file']) post = { text: readFileSync(values['text-file'], 'utf8'), author: null, links: [], blocked: false };
  else post = await fetchPost(url);
  if (post.blocked && !values['text-file']) {
    emit('needText', { message: 'LinkedIn shows this post only to signed-in users. Paste the post text to continue.' });
    console.error(`Failed: the post needs a LinkedIn login. Paste its text (--text-file).${post.reason ? ` [${post.reason}]` : ''}`);
    process.exit(3);
  }
  Object.assign(record, { text: post.text, author: post.author });

  // 2. Links
  say('Following the links in the post');
  record.links = await collectLinks(post.text, post.links);
  say(`   ${record.links.length} link(s): ${record.links.slice(0, 4).join(', ')}${record.links.length > 4 ? ' …' : ''}`);
  save();

  // 3+4. Research the post and analyse the repos it links AT THE SAME TIME: repos linked in the post start right away;
  // repos the research finds on its own (not linked) follow. Repos checked before are linked, not re-run.
  const profile = readFileSync(profilePath(), 'utf8');
  const postId = path.basename(runDir);
  const seen = new Set();
  let chain = Promise.resolve();
  const queueRepo = repo => {
    const key = repo.toLowerCase();
    if (seen.has(key)) return; seen.add(key);
    chain = chain.then(async () => {
      const [, owner, name] = repo.match(/github\.com\/([^/]+)\/([^/]+)/);
      const known = findExisting(owner, name);
      if (known) {
        record.repoRuns.push({ repo, id: known.id, reused: true, verdict: known.verdict, fitScore: known.fitScore });
        say(`   ${owner}/${name}: already checked (${String(known.verdict).toUpperCase()} · ${known.fitScore}/10), not scanned again`);
        save(); return;
      }
      say(`Analysing ${owner}/${name}`, { repo });
      const res = await runRepo(repo, postId);
      const now = findExisting(owner, name);
      record.repoRuns.push({ repo, id: now?.id ?? res.id ?? null, reused: false, verdict: now?.verdict ?? null, fitScore: now?.fitScore ?? null, failed: res.code !== 0 || undefined });
      save();
    });
  };
  for (const r of record.links.map(githubRepoOf).filter(Boolean)) queueRepo(r);

  say('Claude is researching the post and its links');
  record.research = await researchPost({ url, text: post.text, author: post.author, links: record.links, profile, lang: values.lang, model: values.model, cwd: runDir });
  say(`   ${record.research.verdict.toUpperCase()} · ${record.research.title}`, { verdict: record.research.verdict, title: record.research.title });
  save();
  for (const r of record.research.repos.map(githubRepoOf).filter(Boolean)) queueRepo(r);
  await chain;

  record.status = 'ok';
  save();
  writeFileSync(path.join(runDir, 'report.md'), postReport(record));
  upsertRun(runDir);
  emit('done', { id: path.basename(runDir) });
  console.log(`\nDone in ${Math.round((Date.now() - t0) / 60000)} min → ${runDir}`);
} catch (e) {
  record.status = 'failed'; record.error = e.message;
  if (existsSync(runDir)) { save(); upsertRun(runDir); }
  emit('error', { message: e.message, id: path.basename(runDir) });
  console.error(`\nFailed: ${e.message}`);
  process.exit(1);
}

/** Run one repo through bin/repo2demo.mjs, forwarding its progress events (tagged with the repo). */
function runRepo(repo, postId) {
  return new Promise(resolve => {
    const args = [path.join(APP_ROOT, 'bin', 'repo2demo.mjs'), repo, '--lang', values.lang, '--from-post', postId];
    if (values['no-video']) args.push('--no-video');
    if (values.model) args.push('--model', values.model);
    const child = spawn(process.execPath, args, { cwd: APP_ROOT, env: { ...childEnv(), REPO2DEMO_EVENTS: '1' }, windowsHide: true });
    let buf = '', id = null;
    const onData = d => {
      buf += d.toString(); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (line.startsWith('@@EV ')) {
          try { const ev = JSON.parse(line.slice(5)); if (ev.type === 'run') id = ev.id; if (ev.type !== 'done' && ev.type !== 'error') process.stdout.write(`@@EV ${JSON.stringify({ ...ev, repo, sub: true })}\n`); } catch {}
        } else if (line.trim()) console.log(line);
      }
    };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('close', code => resolve({ code, id }));
  });
}

function postReport(r) {
  const a = r.research ?? {};
  const L = [
    `# ${a.title ?? 'LinkedIn post'}`, '', `[The post](${r.url})${r.author ? ` · ${r.author}` : ''}`, '',
    `## Verdict: ${String(a.verdict ?? '').toUpperCase()}`, ...(a.tldr ?? []).map(t => `- ${t}`), '', a.relevance ?? '', '',
    '## What the post says', a.summary ?? '', '', ...(a.keyPoints ?? []).map(k => `- ${k}`), '',
  ];
  if (a.claimsCheck?.length) L.push('## Claims checked', ...a.claimsCheck.map(c => `- **${c.claim}** — ${c.finding}`), '');
  if (a.links?.length) L.push('## Links', ...a.links.map(l => `- [${l.title}](${l.url}) (${l.kind}, worth it: ${l.worthIt}): ${l.summary}`), '');
  if (r.repoRuns.length) L.push('## Repos', ...r.repoRuns.map(x => `- ${x.repo}: ${x.reused ? 'already checked' : x.failed ? 'analysis failed' : 'analysed'}${x.verdict ? ` · ${x.verdict.toUpperCase()} ${x.fitScore}/10` : ''}${x.id ? ` · runs/${x.id}` : ''}`), '');
  if (a.nextSteps?.length) L.push('## Next steps', ...a.nextSteps.map(s => `- ${s}`), '');
  L.push('## The post text', '', '> ' + String(r.text).trim().split('\n').join('\n> '));
  return L.join('\n');
}
