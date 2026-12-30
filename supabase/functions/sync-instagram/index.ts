// Supabase Edge Function: sync-instagram
//
// Pulls recent posts, the profile picture, and any currently-active
// stories from the @solace.executive Instagram Business account, and
// upserts them into public.instagram_posts / instagram_profile /
// instagram_stories -- so the homepage gallery, avatar, and story ring
// all update themselves without manual work.
//
// Same pattern as sync-empty-legs: verify_jwt is off so pg_cron can call
// it without a Supabase JWT, guarded instead by a shared secret header.
// Runs every 30 minutes (see supabase-schema.sql) rather than daily like
// the other syncs, since stories are only live for 24h and staleness
// here is much more noticeable.
//
// Needs the video_url column from bouw-media.sql before this version is
// deployed, otherwise the post upsert fails.
//
// Requires these secrets (Edge Functions -> Secrets):
//   SUPABASE_SERVICE_ROLE_KEY — Project Settings -> API -> service_role
//   SYNC_SECRET               — same value used by sync-empty-legs
//   INSTAGRAM_ACCESS_TOKEN    — long-lived token from the Instagram API
//                               setup page (Meta for Developers). Lives 60
//                               days; this function refreshes it weekly and
//                               keeps the fresh copy in instagram_token
//                               (instagram-token.sql). Only if it ever does
//                               expire, set a new one here by hand.
//   INSTAGRAM_ACCOUNT_ID      — the numeric Instagram Business Account id
// SUPABASE_URL is already injected automatically by Supabase.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.110.2?bundle';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SYNC_SECRET = Deno.env.get('SYNC_SECRET')!;
const INSTAGRAM_ACCESS_TOKEN = Deno.env.get('INSTAGRAM_ACCESS_TOKEN')!;
const INSTAGRAM_ACCOUNT_ID = Deno.env.get('INSTAGRAM_ACCOUNT_ID')!;
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const MAX_POSTS = 12;
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

// Errors can quote the request URL, which carries the token.
const safe = (e: unknown) => String(e).replace(/access_token=[^&\s)"]+/g, 'access_token=***');

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function saveToken(token: string, seed: string) {
  const { error } = await supabase
    .from('instagram_token')
    .upsert({ id: 'main', token, seed, refreshed_at: new Date().toISOString() });
  if (error) console.error('instagram_token write failed:', error.message);
}

// The token for this run. `seed` is the hash of the secret the stored copy
// grew from, so a new secret set by hand always wins over the stored one.
// A failed refresh is not fatal: the current token stays good until it expires.
async function currentToken(): Promise<string> {
  const seed = await sha256(INSTAGRAM_ACCESS_TOKEN);
  const { data: row, error } = await supabase
    .from('instagram_token')
    .select('token, seed, refreshed_at')
    .eq('id', 'main')
    .maybeSingle();
  if (error) {
    console.error('instagram_token read failed:', error.message);
    return INSTAGRAM_ACCESS_TOKEN;
  }
  if (!row || row.seed !== seed) {
    await saveToken(INSTAGRAM_ACCESS_TOKEN, seed);
    return INSTAGRAM_ACCESS_TOKEN;
  }
  if (Date.now() - new Date(row.refreshed_at).getTime() < REFRESH_AFTER_MS) return row.token;

  try {
    const res = await fetch(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${row.token}`
    );
    const body = await res.json();
    if (!res.ok || !body.access_token) throw new Error(body?.error?.message || `Refresh failed: ${res.status}`);
    await saveToken(body.access_token, seed);
    return body.access_token;
  } catch (e) {
    console.error('token refresh failed:', safe(e));
    return row.token;
  }
}

type IgMedia = {
  id: string;
  caption?: string;
  media_type: 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM';
  media_url?: string;
  thumbnail_url?: string;
  permalink: string;
  timestamp: string;
};

async function syncPosts(token: string) {
  const fields = 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp';
  const url =
    `https://graph.instagram.com/v21.0/${INSTAGRAM_ACCOUNT_ID}/media` +
    `?fields=${fields}&limit=${MAX_POSTS}&access_token=${token}`;

  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error?.message || `Fetch failed: ${res.status}`);

  const posts: IgMedia[] = (body.data || []).filter((m: IgMedia) => m.media_type !== 'VIDEO' || m.thumbnail_url);

  const rows = posts.map((m) => ({
    media_id: m.id,
    media_type: m.media_type,
    // media_url stays a still image for every post (the website and older app
    // versions put it straight in an image); the film itself goes in video_url.
    // Instagram leaves media_url out for some videos, then it stays empty.
    media_url: m.media_type === 'VIDEO' ? m.thumbnail_url : m.media_url,
    video_url: m.media_type === 'VIDEO' ? m.media_url || null : null,
    permalink: m.permalink,
    caption: m.caption || null,
    posted_at: m.timestamp,
    active: true,
  }));

  if (rows.length > 0) {
    const { error: upsertError } = await supabase.from('instagram_posts').upsert(rows, { onConflict: 'media_id' });
    if (upsertError) throw upsertError;

    const keptIds = rows.map((r) => r.media_id);
    const { data: existingRows } = await supabase.from('instagram_posts').select('media_id');
    const staleIds = (existingRows || []).map((r) => r.media_id).filter((id) => !keptIds.includes(id));
    if (staleIds.length > 0) {
      const { error: deleteError } = await supabase.from('instagram_posts').delete().in('media_id', staleIds);
      if (deleteError) throw deleteError;
    }
  }

  return rows.length;
}

// Profile picture + active stories are best-effort: if the token doesn't
// carry the right scope, or Instagram briefly errors, the post gallery
// sync above should still succeed rather than the whole run failing.
async function syncProfileAndStories(token: string) {
  const profileUrl = `https://graph.instagram.com/v21.0/${INSTAGRAM_ACCOUNT_ID}?fields=username,profile_picture_url&access_token=${token}`;
  const profileRes = await fetch(profileUrl);
  const profileBody = await profileRes.json();

  const storiesUrl = `https://graph.instagram.com/v21.0/${INSTAGRAM_ACCOUNT_ID}/stories?fields=id,media_type,media_url,permalink,timestamp&access_token=${token}`;
  const storiesRes = await fetch(storiesUrl);
  const storiesBody = await storiesRes.json();
  const activeStories = storiesRes.ok ? storiesBody.data || [] : [];

  const { error: profileError } = await supabase.from('instagram_profile').upsert({
    id: 'main',
    username: profileRes.ok ? profileBody.username || null : null,
    profile_picture_url: profileRes.ok ? profileBody.profile_picture_url || null : null,
    has_active_story: activeStories.length > 0,
    updated_at: new Date().toISOString(),
  });
  if (profileError) throw profileError;

  // Stories are a 24h rolling window -- easiest correct behaviour is to
  // replace the table wholesale each run rather than diffing.
  const { error: storiesDeleteError } = await supabase.from('instagram_stories').delete().not('media_id', 'is', null);
  if (storiesDeleteError) throw storiesDeleteError;
  if (activeStories.length > 0) {
    const { error: storiesInsertError } = await supabase.from('instagram_stories').insert(
      activeStories.map((s: { id: string; media_type: string; media_url: string; permalink: string; timestamp: string }) => ({
        media_id: s.id,
        media_type: s.media_type,
        media_url: s.media_url,
        permalink: s.permalink,
        posted_at: s.timestamp,
      }))
    );
    if (storiesInsertError) throw storiesInsertError;
  }

  return activeStories.length;
}

Deno.serve(async (req) => {
  if (req.headers.get('x-sync-secret') !== SYNC_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 });
  }
  try {
    const token = await currentToken();
    const synced = await syncPosts(token);

    let stories = 0;
    try {
      stories = await syncProfileAndStories(token);
    } catch (e) {
      console.error('syncProfileAndStories failed (non-fatal):', safe(e));
    }

    return new Response(JSON.stringify({ ok: true, synced, stories }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: safe(e) }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }
});
