import {readFileSync} from 'node:fs';

export const SHORT_FORM_MODE = {id: 'short-form', name: 'Short-form lesson'};

// The evidence pipeline handles the operational parts of the installed skill.
// Both provider bridges receive this same lesson prompt.
const lesson = readFileSync(new URL('./watch-short-form.md', import.meta.url), 'utf8').trim();

export function shortFormPrompt(url) {
  return `Source clip: ${url}\n\n${lesson}`;
}

export function shortFormSource(url) {
  const error = 'Paste an HTTPS Instagram Reel or TikTok video link.';
  let source;
  try { source = new URL(url); } catch { throw Error(error); }
  if (source.protocol !== 'https:' || source.username || source.password || source.port) throw Error(error);

  const {hostname, pathname} = source;
  if (['instagram.com', 'www.instagram.com', 'm.instagram.com'].includes(hostname)) {
    const id = pathname.match(/^\/(?:reel|reels)\/([\w-]+)\/?$/)?.[1];
    if (id) return {url: `https://www.instagram.com/reel/${id}/`, videoId: id};
  }
  if (['tiktok.com', 'www.tiktok.com', 'm.tiktok.com'].includes(hostname)) {
    const video = pathname.match(/^\/@[\w.-]+\/video\/(\d+)\/?$/);
    if (video) return {url: `https://www.tiktok.com${video[0].replace(/\/$/, '')}`, videoId: video[1]};
    const share = pathname.match(/^\/t\/([A-Za-z0-9]+)\/?$/);
    if (share) return {url: `https://www.tiktok.com/t/${share[1]}/`, videoId: share[1]};
  }
  if (['vm.tiktok.com', 'vt.tiktok.com'].includes(hostname)) {
    const code = pathname.match(/^\/([A-Za-z0-9]+)\/?$/)?.[1];
    if (code) return {url: `https://${hostname}/${code}/`, videoId: code};
  }
  throw Error(error);
}
