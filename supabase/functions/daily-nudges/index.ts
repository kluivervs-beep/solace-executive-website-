// Supabase Edge Function: daily-nudges
//
// NOTHING here is sent to a member. Each suggestion is stored in
// nudge_proposals (supabase/bouw-team.sql); the owner approves, edits or
// throws it away in the team app, and only approval sends it (decide_nudge).
//
// The concierge chat only ever reacts when a member opens it. This runs
// once a day (pg_cron, see supabase-schema.sql) and, for each active
// member, asks Claude to look at what we actually know about them (saved
// preferences, recent requests, the live yacht/empty-leg/opportunities
// catalog) and decide whether there's ONE genuinely relevant thing worth
// proactively telling them today -- not a daily habit notification, a
// real "we thought of you" moment. Most days, most members get nothing:
// the model is explicitly told to skip rather than invent a reason.
//
// A 4-day cooldown per member (regardless of nudge type) keeps this from
// ever feeling like a drip campaign even if the model wanted to fire
// every day.
//
// Runs on a schedule via pg_cron + pg_net (see supabase-schema.sql). Can
// also be triggered manually: POST to this function's URL with header
// 'x-sync-secret: <SYNC_SECRET>' (reuses the same shared secret as
// sync-empty-legs/sync-instagram/birthday-check).
//
// Requires these secrets (Edge Functions -> Secrets):
//   SUPABASE_SERVICE_ROLE_KEY: Project Settings -> API -> service_role
//   ANTHROPIC_API_KEY:         console.anthropic.com
//   SYNC_SECRET:               same value used by the other sync jobs
// SUPABASE_URL is already injected automatically by Supabase.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.110.2?bundle';
import { amsterdamDate, cleanCopy, upcomingOccasions } from './occasions.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY')!;
const SYNC_SECRET = Deno.env.get('SYNC_SECRET')!;
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const MODEL = 'claude-haiku-4-5-20251001';
// A member never gets two nudges within MIN_GAP_DAYS, and never more than
// MAX_PER_WEEK in any rolling 7 days. Calendar moments (Friday, Valentine's
// Day, ...) make a message worth sending, so this is a bit more frequent
// than the old flat 4-day cooldown, but still capped well below a drip.
const MIN_GAP_DAYS = 2;
const MAX_PER_WEEK = 2;
// A proposal nobody decided on goes stale ("this weekend"), so the run two
// days later retires it.
const PROPOSAL_TTL_HOURS = 44;

const DECIDE_TOOL = {
  name: 'decide_nudge',
  description: 'Decide whether to send this member a single proactive notification today.',
  input_schema: {
    type: 'object',
    properties: {
      should_nudge: { type: 'boolean', description: 'True only if there is a genuinely relevant, specific reason to reach out today.' },
      nudge_type: { type: 'string', description: 'Short category, e.g. "empty_leg", "birthday_soon", "yacht_match", "villa_match", "opportunity".' },
      title: { type: 'string', description: 'Push notification title, max ~40 characters, in the language given for this member. No em dashes, no emoji.' },
      body: { type: 'string', description: 'Push notification body, one short warm sentence in the language given for this member. Specific to this member or to the calendar moment, never generic marketing copy. No em dashes, no emoji.' },
    },
    required: ['should_nudge'],
  },
};

async function decideNudge(context: string, lang: 'nl' | 'en' | null): Promise<{ nudge_type: string; title: string; body: string } | null> {
  const langRule = lang
    ? `Write the title and body in ${lang === 'nl' ? 'Dutch' : 'English'}. This is the language the member uses in the app, never mix languages.`
    : 'Write in Dutch unless the member\'s notes or requests are in English, in which case write in English. Never mix languages.';
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 500,
      tools: [DECIDE_TOOL],
      tool_choice: { type: 'tool', name: 'decide_nudge' },
      messages: [
        {
          role: 'user',
          content: `You are the proactive half of Solace Executive's concierge. You only speak up when it is genuinely worth it. Never invent availability, prices, venues or a reason; only use what is given below.

${langRule}

What makes a message worth sending:
1. Something specific from this member's own notes, requests, stay or birthday, or a matching item in the catalog below.
2. Or a calendar moment listed under "Upcoming moments" (a Friday before the weekend, Valentine's Day, Mother's Day, and so on). For a calendar moment a short, warm offer to arrange something is enough, for example offering to book a table or find a weekend away. Phrase it as an offer or a question. Do NOT name any restaurant, club or hotel that is not in the data below, and do not promise a price or availability.
If neither applies, or the member was recently sent something similar (see "Recently sent"), decide NOT to nudge. A vague "check out our catalog" is never acceptable.

Emphasis: most members are best served by hotels, restaurants, evenings out and weekends away. Mention private jets, empty legs and yachts only when the member's own notes or requests point to them, or when an item below matches what they asked for. Never push a jet on someone whose history is about dinners and weekends.

Pricing is always straight: only quote a price if it appears in the data, and never hint at extra costs or fine print.

Copy rules: no em dashes, no emoji, no exclamation marks, one short sentence, warm and calm, never salesy.

${context}`,
        },
      ],
    }),
  });
  if (!res.ok) {
    console.error('Anthropic error:', res.status, await res.text());
    return null;
  }
  const data = await res.json();
  const toolUse = data.content?.find((b: { type: string }) => b.type === 'tool_use');
  if (!toolUse?.input?.should_nudge) return null;
  const { nudge_type, title, body } = toolUse.input as { nudge_type?: string; title?: string; body?: string };
  if (!title || !body) return null;
  return { nudge_type: nudge_type || 'general', title: cleanCopy(title), body: cleanCopy(body) };
}

// Optional categories a member can switch off in Settings. Requests and
// concierge replies are never optional and never go through this.
function pushWanted(prefs: Record<string, boolean> | null | undefined, key: string): boolean {
  if (prefs?.muteOptional) return false;
  return prefs?.[key] !== false;
}

Deno.serve(async (req) => {
  if (req.headers.get('x-sync-secret') !== SYNC_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 });
  }

  // Test mode, only reachable with the shared secret like everything else:
  //   ?dry=1               decide and return the messages, store nothing
  //   ?dry=1&ignore_gap=1  same, but skip the frequency caps so a test never
  //                        comes back empty just because of a recent nudge
  //   ?member=<profile id> only this member
  const url = new URL(req.url);
  const dry = url.searchParams.get('dry') === '1';
  const ignoreGap = dry && url.searchParams.get('ignore_gap') === '1';
  const onlyMember = url.searchParams.get('member');
  const forcedDate = dry ? url.searchParams.get('date') : null; // YYYY-MM-DD, to preview e.g. Valentine's week
  const now = forcedDate ? new Date(`${forcedDate}T09:00:00Z`) : new Date();
  const occasions = upcomingOccasions(now);
  const today = amsterdamDate(now);
  const occasionsText = occasions.length
    ? occasions
        .map((o) => `- ${o.en} (${o.nl}): ${o.daysAway === 0 ? 'today' : o.daysAway === 1 ? 'tomorrow' : `in ${o.daysAway} days`}. Idea: ${o.idea}`)
        .join('\n')
    : '(none right now)';
  const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const todayText = `${weekdayNames[today.weekday]} ${today.d}-${today.m}-${today.y}`;

  try {
    const { data: yachts } = await supabase
      .from('yachts')
      .select('name, model, base_harbour, price_from')
      .eq('active', true)
      .order('sort_order')
      .limit(20);
    const yachtsList = (yachts || []).map((y) => `- ${y.name} (${y.model}, ${y.base_harbour || 'onbekend'}, vanaf €${y.price_from || '?'})`).join('\n');

    const { data: emptyLegs } = await supabase
      .from('empty_legs')
      .select('origin, destination, departure_at, price_from')
      .eq('active', true)
      .gte('departure_at', new Date().toISOString())
      .order('departure_at')
      .limit(15);
    const emptyLegsList = (emptyLegs || [])
      .map((e) => `- ${e.origin} -> ${e.destination}, ${new Date(e.departure_at).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })}, vanaf €${e.price_from}`)
      .join('\n');

    const { data: opportunities } = await supabase
      .from('opportunities')
      .select('title, description, tag')
      .eq('active', true)
      .order('sort_order')
      .limit(5);
    const opportunitiesList = (opportunities || []).map((o) => `- [${o.tag}] ${o.title}: ${o.description || ''}`).join('\n');

    // is_member_active is set only by stripe-webhook on a real subscription
    // payment/cancellation -- with no membership fee charged yet, it's false
    // for every profile including staff's own accounts, which silently
    // matched zero rows here. Just a push token is enough to qualify.
    // Deliberately NOT excluding admins: Kluiver wants his own admin
    // account (used in "View as Member" mode) to receive these too, so he
    // can see exactly what members get in real time rather than guessing.
    const { data: members, error: membersError } = await supabase
      .from('profiles')
      .select('*')
      .not('push_token', 'is', null);
    if (membersError) throw membersError;

    if (!dry) {
      const { error: expireError } = await supabase
        .from('nudge_proposals')
        .update({ status: 'expired', decided_at: now.toISOString() })
        .eq('status', 'pending')
        .lt('created_at', new Date(now.getTime() - PROPOSAL_TTL_HOURS * 60 * 60 * 1000).toISOString());
      // Without the table there is nowhere to put proposals: stop before
      // spending any AI calls.
      if (expireError) throw expireError;
    }

    let nudged = 0;
    let skipped = 0;
    const previews: Array<{ member: string; lang: string | null; nudge_type: string; title: string; body: string }> = [];

    for (const member of members || []) {
      if (onlyMember && member.id !== onlyMember) continue;
      if (!pushWanted(member.notification_prefs, 'offers')) {
        skipped++;
        continue;
      }
      const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: lastWeek } = await supabase
        .from('member_nudges')
        .select('nudge_type, message, created_at')
        .eq('member_id', member.id)
        .gte('created_at', weekAgo)
        .order('created_at', { ascending: false });
      const sent = lastWeek || [];
      // Proposals still waiting, or thrown away, count too: the same idea must
      // not come back the next morning.
      const { data: proposals } = await supabase
        .from('nudge_proposals')
        .select('title, body, status, created_at')
        .eq('member_id', member.id)
        .in('status', ['pending', 'rejected'])
        .gte('created_at', weekAgo)
        .order('created_at', { ascending: false });
      const open = proposals || [];
      if (!ignoreGap) {
        const gapSince = now.getTime() - MIN_GAP_DAYS * 24 * 60 * 60 * 1000;
        const waiting = open.some((p) => p.status === 'pending' || new Date(p.created_at).getTime() > gapSince);
        const tooSoon = sent.length > 0 && new Date(sent[0].created_at).getTime() > gapSince;
        if (waiting || tooSoon || sent.length >= MAX_PER_WEEK) {
          skipped++;
          continue;
        }
      }
      const recentlySent =
        [
          ...sent.map((n) => `- ${n.nudge_type}: ${n.message}`),
          ...open.filter((p) => p.status === 'rejected').map((p) => `- rejected by the team, do not suggest again: ${p.title}: ${p.body}`),
        ].join('\n') || '(nothing in the last 7 days)';

      // The member can switch off what Solène remembers and looks back at.
      const useNotes = member.preferences?.solene_memory !== 'off';
      const useHistory = member.preferences?.solene_history !== 'off';
      const { data: recentRequests } = useHistory
        ? await supabase
            .from('requests')
            .select('service')
            .eq('member_id', member.id)
            .order('created_at', { ascending: false })
            .limit(5)
        : { data: [] };
      const requestsList = (recentRequests || []).map((r) => `- ${r.service}`).join('\n') || '(geen eerdere verzoeken)';

      let birthdayNote = '';
      if (member.birthday) {
        const today = new Date();
        const [, mm, dd] = (member.birthday as string).split('-');
        const nextBirthday = new Date(today.getFullYear(), Number(mm) - 1, Number(dd));
        if (nextBirthday < today) nextBirthday.setFullYear(today.getFullYear() + 1);
        const daysUntil = Math.round((nextBirthday.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
        if (daysUntil > 0 && daysUntil <= 10) birthdayNote = `\n\nHun verjaardag is over ${daysUntil} dagen.`;
      }

      const memberLang: 'nl' | 'en' | null = member.preferred_lang === 'nl' || member.preferred_lang === 'en' ? member.preferred_lang : null;

      const context = `Today: ${todayText}

Upcoming moments:
${occasionsText}

Recently sent to this member:
${recentlySent}

Lid: ${member.full_name || 'onbekend'}
Opgeslagen voorkeuren:
${(useNotes && member.concierge_notes) || '(geen)'}

Recente verzoeken:
${requestsList}${birthdayNote}

Beschikbare yachts:
${yachtsList || '(geen)'}

Beschikbare empty legs:
${emptyLegsList || '(geen)'}

Huidige highlights:
${opportunitiesList || '(geen)'}`;

      const decision = await decideNudge(context, memberLang);
      if (!decision) {
        skipped++;
        continue;
      }

      if (dry) {
        previews.push({ member: member.full_name || member.id, lang: memberLang, ...decision });
        nudged++;
        continue;
      }

      const { error: insertError } = await supabase.from('nudge_proposals').insert({
        member_id: member.id,
        nudge_type: decision.nudge_type,
        title: decision.title,
        body: decision.body,
        lang: memberLang,
      });
      if (insertError) {
        console.error('Failed to store proposal:', insertError);
        continue;
      }
      nudged++;
    }

    // Tell the team there is something to look at.
    if (!dry && nudged > 0) {
      const { data: admins } = await supabase.from('profiles').select('push_token').eq('is_admin', true).not('push_token', 'is', null);
      for (const admin of admins || []) {
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            to: admin.push_token,
            title: 'Voorstellen wachten op jou',
            body: `${nudged === 1 ? 'Er staat 1 bericht' : `Er staan ${nudged} berichten`} klaar om te bekijken. Er is niets verstuurd.`,
            sound: 'default',
            data: { type: 'nudge_review' },
          }),
        });
      }
    }

    return new Response(JSON.stringify({ ok: true, dry, nudged, skipped, occasions: occasions.map((o) => o.key), previews }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (err) {
    console.error('daily-nudges error:', err);
    return new Response(JSON.stringify({ ok: false, error: String(err) }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }
});
