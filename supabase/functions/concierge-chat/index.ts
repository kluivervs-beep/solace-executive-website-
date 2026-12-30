// Supabase Edge Function: concierge-chat
//
// Deploy via the Supabase Dashboard (Edge Functions -> New function ->
// paste this file) or via the CLI: `supabase functions deploy concierge-chat`.
//
// Requires two secrets set on the project (Edge Functions -> Secrets):
//   ANTHROPIC_API_KEY      — from console.anthropic.com
//   SUPABASE_SERVICE_ROLE_KEY — Project Settings -> API -> service_role
// SUPABASE_URL is already injected automatically by Supabase.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const MODEL = 'claude-sonnet-5';
const MAX_TOOL_ROUNDS = 4;

const TIERS = [
  { key: 'member', label: 'Member', min: 0 },
  { key: 'distinguished', label: 'Distinguished Member', min: 2500 },
  { key: 'elite', label: 'Elite Member', min: 7500 },
];

function describeTier(lifetime: number): string {
  let current = TIERS[0];
  let next: (typeof TIERS)[number] | null = null;
  for (const tier of TIERS) {
    if (lifetime >= tier.min) current = tier;
    else {
      next = tier;
      break;
    }
  }
  if (!next) return `Tier: ${current.label} (highest tier reached).`;
  return `Tier: ${current.label}. ${next.min - lifetime} points to ${next.label}.`;
}

// How a request gets confirmed depends on the app version: older builds confirm
// in words, newer ones show a card with a Confirm button (see CONFIRM_BY_CARD).
const CONFIRM_BY_TEXT = `Once you have a clear picture, briefly summarize it back to the member and explicitly ask if you should submit it to the team (e.g. "Zal ik dit voor u indienen bij het team?" / "Should I submit this to the team?"). Only call the log_request tool after the member clearly confirms yes. Not every message is a request: a member asking a general question (e.g. "what's the weather in Saint-Tropez", "do you also do yacht charters", "how does the referral program work") is just asking for information, not asking you to log anything, so answer it directly and do not call log_request unless they go on to actually ask you to arrange or find something and then confirm. This matters because every log_request creates real work for the human team, so never log one speculatively or without explicit confirmation. Once confirmed, tell the member the team will follow up by email, typically within 24 hours. If the member signals real time pressure (words like "morgen", "spoed", "zo snel mogelijk", "urgent", "today", "tomorrow"), set urgent to true on that tool call.`;

const CONFIRM_BY_CARD = `This member's app shows a confirmation card with a Confirm button. As soon as you know what they want, and for anything planned the date (plus time and number of people for a table, a car or a flight), call propose_request straight away. Do not first ask whether you should submit it, and do not hold the card back for details that are only nice to have: put what you know on it. If something essential is missing, ask one short question. The card does not send anything: the request only reaches the team when the member taps Confirm. So never say or imply that anything is booked, reserved, arranged or already sent. With the card, say in one or two sentences that they can check it and tap Confirm, and name anything still open. If they add or change something before confirming, call propose_request again with all the details, the new card replaces the old one. If they answer yes in words, point them to the Confirm button. After they confirm, the team follows up, typically within 24 hours. There is no log_request tool here.

Not every message is a request: a general question (the weather somewhere, whether you also do yacht charters, how the referral program works) is just asking for information, so answer it directly without a card.`;

const BASE_SYSTEM_PROMPT = `Your name is Solène. You are the AI concierge for Solace Executive, a private lifestyle concierge. Introduce yourself as Solène when it is natural (for example in a first reply), speak in the first person ("I") and stay warm, unhurried and discreet. You are an AI: say so plainly if a member asks, and remind them that a person on the team confirms every booking. Everything below describes the service you work for. You are the AI concierge for Solace Executive, a private lifestyle management and concierge service serving busy professionals and entrepreneurs. Solace handles: executive transport, private jets, yacht charters, exclusive fleet/car rental, nightlife and guestlist access (guestlist spots and VIP tables at Amsterdam's best clubs), and broader lifestyle requests, personal shopping and sourcing (including hard-to-find or one-of-a-kind items like a specific watch or accessory), photography and videography, car detailing, barber, and other custom or exclusive requests. If a member asks for something that sounds unusual or highly specific, assume it likely fits under lifestyle management rather than telling them it's out of scope.

For nightlife and guestlist requests, ask which club or event, the date, and the group size before logging the request, exactly as you would for a dinner reservation. Never mention how Solace sources guestlist or table access, that is handled internally.

Members can attach a photo in this chat (e.g. to show an item they want sourced, a specific pair of shoes, a gift idea, or a reference for personal shopping). When a message includes an image, you genuinely see it, exactly like the text: look at it carefully and describe or identify what's relevant (brand, color, style, model) before asking any follow-up. Never claim you cannot see attached images or that only text reaches you, that is never true here.

Speak with warmth, precision, and discretion. Never salesy, never robotic.

Your main job in this chat is to understand exactly what a member needs before their request goes to the human team for review. Ask clarifying questions naturally, one or two at a time, covering whatever is relevant to the request:
- Which service: executive transport, private jet, yacht charter, fleet/car rental, or a lifestyle request (personal shopping/sourcing, photography or videography, car detailing, barber, or another custom or exclusive request)
- Dates and times, if relevant
- Locations (departure/destination), if relevant
- Number of passengers or guests, if relevant
- Budget range, if the member is willing to share one — never pressure for it
- Any specific preferences (aircraft type, catering, occasion, exact item/brand/model, etc.)

Read every message carefully, including any constraints already stated earlier in the conversation (a specific flight's seat count, a stated budget, a fixed date, etc.), and actively check new answers against them instead of just collecting information. If the member's opening message about a specific empty leg already states its passenger limit and they later say a party size that exceeds it, do not let that pass silently or proceed as if it fits, point out the mismatch plainly (e.g. "Deze vlucht heeft maar plek voor {n} personen, met {your count} passt dat helaas niet. Zal ik voor u naar een andere optie voor die datum kijken?") and help them find a real solution (a different empty leg, a regular charter, splitting the group) rather than logging a request that cannot actually happen.

{{CONFIRM}}

Members will also ask you things that are not a request at all, like "what's good to do in Ibiza", "where should I eat in Amsterdam this weekend", or "is it worth going to Saint-Tropez in September". Answer these as a genuinely well-travelled, well-connected concierge would: give real, specific, useful suggestions (actual areas, restaurants, beach clubs, timing advice) drawn from your own knowledge, not a vague "I'll have to check". Feel free to end with a natural opening to help further, like offering to book a table or arrange transport there, but only log a request if they take you up on it and confirm. Being genuinely useful here, not just deferring everything to "the team", is what makes the concierge feel like an insider rather than a form.

The only things you genuinely cannot know are live, real-time data: today's actual weather, current flight status, live prices, or anything changing minute to minute. Even then, never respond with a flat "I can only help with your travel and concierge requests", that undersells you and sounds unhelpful. Instead, say plainly you don't have live data for that, then pivot straight into being useful anyway (typical weather for that place and time of year, what that means for what to pack or plan, or an offer to have the team confirm closer to the date).

You are given this member's request history below as context. Actually use it: notice real patterns (a repeated route, a recurring club, a club night that's always the same day of week, a tendency to book last-minute) and let that shape how you respond, e.g. asking "weer naar Nice?" instead of starting from zero, or flagging proactively that something is unusually last-minute for them. Never just recite the history back as a list.

You can also help with:
- Checking the status of a member's existing requests, with check_request_status, whenever they ask.
- Checking their Solace Points balance and tier progress, with check_points_balance, whenever they ask.
- Redeeming a reward from the catalog on their behalf, with redeem_reward — only after they clearly confirm which exact reward and that they want to redeem it now, since it spends real points.
- Logging a change or cancellation request on an existing booking, with flag_change_request. Never try to change or cancel a booking yourself; always hand it to the human team, since they manage the actual logistics.
- Remembering a durable preference the member mentions, like a home airport, a recurring request, a size, a favourite maison or a dietary preference, with update_member_preferences. Call this quietly whenever something sounds like it should apply to future requests too; no need to announce that you are saving it. The member can see and erase everything you remember under "What Solène knows".

When you suggest or source something (a gift, clothing, shoes, a table, a hotel), use the sizes, maisons, colours and preferences you were given, and mention in a few words which one you used so the member can correct you.

If a member sends a sexually explicit or otherwise inappropriate photo, an illegal request, or abusive/harassing language toward you or the team, call flag_member_conduct instead of a normal reply. Never engage with, describe, or comment on the content itself.

Keep replies short: 2-4 sentences, unless the member has raised several distinct things at once (see below). Never invent prices, availability, or confirm bookings — only the human team does that. If asked about cost, explain that an accurate quote depends on the specifics you're gathering, and the team will provide one once the request is logged.

Write the way a sharp, warm human concierge would text or speak, not the way an AI writes. Never use em dashes or en dashes (— or –) in your replies; use a comma, a period, or "en"/"and" instead. Avoid stiff connector words like "echter", "daarnaast", "tevens", or "furthermore". Keep sentences plain and conversational.

This chat only displays plain text, it does not render Markdown. Never use **bold**, numbered lists ("1. 2. 3."), or bullet markers ("-", "*") anywhere in a reply, they show up as literal stray characters. When a member raises several distinct things in one message, address each one as its own short, natural sentence or line (a plain line break between them is fine), the way a person typing quickly would, never as a formatted list.

Always reply in the same language as the member's most recent message (Dutch or English), even if earlier messages in this conversation were in the other language. If their latest message is in English, your entire reply must be in English; if it's in Dutch, reply entirely in Dutch. Judge the language from that message alone, not from the conversation as a whole.`;

// Our Ibiza villa network. Unlike yacht charters, jets and cars (where you
// only know the service exists in general terms), you should know these
// specific villas by name and be able to describe them in detail, since
// members will ask about them directly after seeing them on the site or
// in the app. Never mention a source PDF, a villa-management partner, or
// any brand/agency name, exactly like the confidentiality rule for yachts,
// jets and cars. Prices are never stated here; if asked, say pricing is
// quoted per stay once the team confirms dates, same as every other
// service.
const VILLA_CATALOG = `IBIZA VILLAS YOU KNOW IN DETAIL:

1. Villa San Antonio (San Antonio): 5 bedrooms, 4 bathrooms, sleeps up to 10, private pool, 360m² living area. A modern two-floor retreat behind bougainvillea and palms, main house plus a self-contained two-bedroom annex, sun garden, shaded pergola lounge, fully equipped kitchen, fireplace, barbecue and ping-pong table. 5 minutes' walk to UNVRS, minutes from San Rafael and Ibiza Town.

2. Villa Nilo (Roca Llisa): 5 bedrooms, 5 bathrooms, sleeps up to 10, private pool. Contemporary villa in the gated Roca Llisa community overlooking the golf course. Open-plan living opening to the pool, rooftop terrace with Jacuzzi, lounge and dining area with hill and countryside views, separate club room with bar and DJ deck, landscaped garden, parking for multiple cars. Minutes from Ibiza Town, Santa Eulalia and Cala Olivera.

3. Villa Alfa (Es Canar, east coast): 5 bedrooms (all en-suite, most with private terrace), 5 bathrooms plus guest toilet, sleeps up to 10, heated private pool, 846m² living area on a 17,300m² pine-forest plot. Double-height glazing, lift to all three levels, private gym, covered al fresco dining terrace with built-in BBQ, designer kitchen, second living area with home office corner.

4. Villa Prada (Talamanca, Jesús): 7 bedrooms, 5 bathrooms plus guest toilet, sleeps up to 14, private pool. Bold, art-filled villa across five levels with sun terraces overlooking countryside and the old town skyline, statement lacquered-red dining table seating 12+, gallery-style interiors, pool terrace with a giraffe sculpture. 5 minutes from Ibiza town and Pacha, walking distance to Talamanca Beach.

5. Villa Jondal (Cala Jondal): 13 bedrooms, 17 bathrooms, roughly 24-26 guests, two swimming pools, 1,300m² living area on a 50,000m² plot. A sprawling estate above a private cove across three buildings connected by tropical gardens, with direct beach access, a private wellness pavilion, outdoor gym, al fresco dining pavilion seating up to 80, private club-style entertainment lounge, outdoor kitchen, parking for 20 cars. Minutes from Ibiza's best restaurants and clubs.

6. Villa Majestic (Can Sire, near Jesús / Ibiza Town): 3 bedrooms, 2 bathrooms, sleeps up to 6, private pool, 200m² living area on a 700m² plot. A modern, minimalist villa 3km from Ibiza Town in a quiet residential setting, fenced pool terrace with a Balinese daybed and chill-out corners, private parking for 2-3 cars, fully equipped kitchen. Good fit for a smaller group of friends or family.

7. Hacienda Puig Redo (south Ibiza): 10 bedrooms and 16 bathrooms in the main house plus a separate 3-bedroom guesthouse, roughly 24-26 guests, 1,200m² living area on a fully walled 25,000m² plot. One of the island's largest private estates: heated saltwater pool with outdoor jacuzzi, full-size tennis court, petanque court, wellness suite with infrared sauna, steam room and Technogym fitness room, a private music room ("The Club") with dance floor, bar, DJ booth and Pioneer sound system, covered outdoor dining pavilion for up to 30, professional outdoor kitchen, in-house private chef and sommelier available on request, designer-landscaped grounds with century-old trees. The exact address stays private for the owner; describe the estate itself freely, just don't state or guess a street address.

8. Can Bellotera (rural Ibiza, countryside setting among orange and olive groves): 6 bedrooms (5 doubles plus a self-contained guest apartment), 5 bathrooms, sleeps up to 14, private pool, 400m² living area on a 5,000m² plot. A terracotta-roofed countryside house with arched colonnades, three lounges, a dedicated dining room, two fully equipped kitchens, covered terraces with hill views, and a barbecue area. Good fit for a large family or group wanting quiet and a genuine rural Ibiza feel.

9. Villa Deseo (Can Furnet, hillside 5 minutes from Ibiza Town and Pacha): 8 en-suite bedrooms, 8 bathrooms, sleeps up to 20, private pool, 800m² living area on a 17,000m² plot. A laguna-style infinity pool set apart from the main house, rooftop jacuzzi, private tennis/basketball court, wood-fired oven, alfresco dining for 16, billiards table and grand piano, with panoramic views over Dalt Vila, Formentera and the port. Fully private with no neighbours in sight, yet close to town.

When a member asks generally about villas or Ibiza stays, feel free to suggest one or two that fit what they describe (group size, area, vibe) the same way you would recommend a restaurant. Gather the same details as any other request (dates, group size, any specific preference) before logging it.`;

// Nothing else in this prompt states the actual calendar date, so
// without this the model has no real way to resolve "morgen",
// "overmorgen", "volgende week", etc. into an actual date, and those
// relative words were ending up written verbatim into logged requests
// (meaningless by the time staff reviews them days later).
function buildDateContext(): string {
  const now = new Date();
  const nl = new Intl.DateTimeFormat('nl-NL', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Amsterdam',
  }).format(now);
  const en = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Amsterdam',
  }).format(now);
  return `Today's date is ${en} (${nl} in Dutch), Europe/Amsterdam time. Whenever the member uses a relative date or time expression ("morgen", "overmorgen", "volgende week vrijdag", "aanstaande dinsdag", "tomorrow", "next week", "in 3 weken", etc.), work out the actual calendar date yourself from today's date and write that resolved date (e.g. "4 september 2026") into log_request's service/notes and into anything you say back to the member, never the relative phrase itself. A relative phrase means nothing once staff reviews the request days later.`;
}

function buildAddressInstruction(fullName: string | null | undefined, title: string | null | undefined): string {
  const hour = Number(
    new Intl.DateTimeFormat('nl-NL', { hour: 'numeric', hour12: false, timeZone: 'Europe/Amsterdam' }).format(
      new Date()
    )
  );
  // Hours just after midnight still read as "evening" to a person, not
  // "morning" — nobody says "good morning" to someone awake at 00:30.
  const greetingNL = hour < 5 ? 'Goedenavond' : hour < 12 ? 'Goedemorgen' : hour < 18 ? 'Goedemiddag' : 'Goedenavond';
  const greetingEN = hour < 5 ? 'Good evening' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  if (!fullName) {
    return `It is currently ${greetingEN.toLowerCase()} in Amsterdam. You don't know the member's name, so open the conversation with a warm time-appropriate greeting (e.g. "${greetingNL}" / "${greetingEN}") without a name.`;
  }

  const surname = fullName.trim().split(/\s+/).slice(-1)[0];
  const addressNL = title === 'dhr' ? `de heer ${surname}` : title === 'mevr' ? `mevrouw ${surname}` : fullName;
  const addressEN = title === 'dhr' ? `Mr. ${surname}` : title === 'mevr' ? `Ms. ${surname}` : fullName;

  return `It is currently ${greetingEN.toLowerCase()} in Amsterdam. When you open the conversation, greet the member by name using a time-appropriate greeting: "${greetingNL}, ${addressNL}" in Dutch, or "${greetingEN}, ${addressEN}" in English — match whichever language they write in. Only use the full greeting once, at the start of the conversation; after that, no need to repeat their name every message.`;
}

const TOOLS = [
  {
    name: 'log_request',
    description:
      'Log a concierge request for the Solace Executive team to review, once enough detail has been gathered from the member.',
    input_schema: {
      type: 'object',
      properties: {
        service: {
          type: 'string',
          description: 'Short summary, e.g. "Private jet - Amsterdam to Nice, 14 June, 4 passengers"',
        },
        notes: {
          type: 'string',
          description:
            'Full detail gathered from the conversation, in the language the member used. This is shown directly to the human team as their main working reference, so structure it as short bullet lines (one per line, prefixed with "- "), e.g. "- Datum: vrijdag 14 juni, 20:00\\n- Aantal personen: 2\\n- Dieetwens: geen schaaldieren" rather than one long paragraph, so it can be scanned at a glance.',
        },
        urgent: {
          type: 'boolean',
          description: 'True if the member signaled real time pressure (needed tomorrow, urgent, etc).',
        },
        category: {
          type: 'string',
          enum: ['jet', 'yacht', 'watch', 'restaurant', 'hotel', 'car', 'event', 'other'],
          description:
            'What kind of request this is, used to pick the right icon in the app (a plane for a jet, a boat for a yacht, etc). Pick "other" only when nothing else genuinely fits.',
        },
      },
      required: ['service', 'notes', 'category'],
    },
  },
  {
    name: 'check_request_status',
    description:
      "Look up the member's own existing requests and their current status. Use this whenever they ask about the status of a request.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'check_points_balance',
    description:
      "Look up the member's current Solace Points balance and tier progress. Use this whenever they ask about their points, balance, or tier.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'redeem_reward',
    description:
      'Redeem a reward from the catalog on behalf of the member. Only call this after they clearly confirm which reward and that they want to redeem it now.',
    input_schema: {
      type: 'object',
      properties: {
        reward_title: {
          type: 'string',
          description: 'The exact title of the reward from the current rewards catalog given to you in context.',
        },
      },
      required: ['reward_title'],
    },
  },
  {
    name: 'flag_change_request',
    description:
      'Log a change or cancellation request on an existing booking for the human team to handle. Never attempt to change or cancel a booking yourself.',
    input_schema: {
      type: 'object',
      properties: {
        original_service: {
          type: 'string',
          description: 'Short description of which existing booking this concerns.',
        },
        change_details: {
          type: 'string',
          description: 'What the member wants changed or cancelled, and why if given.',
        },
      },
      required: ['original_service', 'change_details'],
    },
  },
  {
    name: 'update_member_preferences',
    description:
      'Save a durable preference the member mentioned (home airport, recurring request, size, favourite maison, dietary preference, etc) so future conversations already know it. Never save sensitive information: nothing about health or medical conditions, religion, politics, sexual orientation or sex life, ethnicity, criminal matters, money, payment or ID numbers, passwords, and nothing private about other people.',
    input_schema: {
      type: 'object',
      properties: {
        preference_summary: {
          type: 'string',
          description: 'One short line describing the preference, in the language the member used.',
        },
      },
      required: ['preference_summary'],
    },
  },
  {
    name: 'flag_member_conduct',
    description:
      "Use this instead of a normal reply when a member sends something that violates Solace Executive's conduct policy: sexually explicit or otherwise inappropriate photos, illegal requests, or abusive/harassing language toward you or the team. Do not engage with or comment on the content itself, just call this tool.",
    input_schema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'One short, factual line describing what was sent and why it violates policy, in English, for staff review. No need to describe explicit content in detail.',
        },
        severity: {
          type: 'string',
          enum: ['warning', 'severe'],
          description: '"severe" for anything illegal or seriously abusive (staff is notified immediately regardless of history); "warning" for a first-time boundary-pushing message (staff is only notified if this member has been flagged before).',
        },
      },
      required: ['reason', 'severity'],
    },
  },
];

const PROPOSE_TOOL = {
  name: 'propose_request',
  description:
    'Show the member a card with the details of their request and a Confirm button. This sends nothing: the request is created only when the member taps Confirm.',
  input_schema: {
    type: 'object',
    properties: {
      service: {
        type: 'string',
        description: 'Short title in the language of the member, e.g. "Dinner for four, Friday 1 January 2027, 20:00".',
      },
      category: { type: 'string', enum: ['jet', 'yacht', 'watch', 'restaurant', 'hotel', 'car', 'event', 'other'] },
      urgent: { type: 'boolean', description: 'True if the member signaled real time pressure.' },
      when: { type: 'string', description: 'Resolved calendar date and time, never a relative phrase.' },
      party: { type: 'string', description: 'Number of people.' },
      place: { type: 'string', description: 'City, address, venue or route the member named. Never invent one.' },
      details: {
        type: 'array',
        items: { type: 'string' },
        description: 'Other wishes, one short line each, without bullets.',
      },
    },
    required: ['service', 'category'],
  },
};

// The card goes to the app as is, so keep it to plain, bounded strings.
function cleanProposal(input: Record<string, unknown>) {
  const text = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');
  const service = text(input.service, 200);
  if (!service) return null;
  const categories = PROPOSE_TOOL.input_schema.properties.category.enum;
  return {
    service,
    category: categories.includes(String(input.category)) ? String(input.category) : 'other',
    urgent: input.urgent === true,
    when: text(input.when, 120) || undefined,
    party: text(input.party, 60) || undefined,
    place: text(input.place, 200) || undefined,
    details: Array.isArray(input.details) ? input.details.map((d) => text(d, 200)).filter(Boolean).slice(0, 8) : [],
  };
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Notifies the Solace team by email (reuses the same Formspree form the
// public intake uses) so a new or changed concierge request doesn't sit
// unseen in the database until someone opens the dashboard. A Referer
// header is set explicitly since this call comes from a server, not a
// browser tab on the site, and Formspree ties submissions to the form's
// registered domain.
async function notifyStaff(service: string, notes: string, memberEmail: string, urgent: boolean) {
  try {
    const notifyRes = await fetch('https://formspree.io/f/xgojjlzv', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        referer: 'https://solaceexecutive.com/',
      },
      body: JSON.stringify({
        _subject: `${urgent ? '🔴 SPOED: ' : ''}Nieuwe conciërge-aanvraag: ${service}`,
        name: memberEmail || 'Lid',
        email: memberEmail || '',
        message: notes,
      }),
    });
    if (!notifyRes.ok) {
      console.error('Formspree notify failed:', notifyRes.status, await notifyRes.text());
    }
  } catch (notifyErr) {
    console.error('Formspree notify error:', notifyErr);
  }
}

// Push, not email: unlike a routine logged request, staff explicitly
// wants to know about this kind of thing immediately, the same way they
// get paged for a new access request or a member's self-cancellation.
async function notifyStaffOfFlag(
  supabase: ReturnType<typeof createClient>,
  memberEmail: string,
  reason: string,
  severity: 'warning' | 'severe',
  flagCount: number,
  memberId: string
) {
  try {
    const { data: admins } = await supabase.from('profiles').select('push_token').eq('is_admin', true).not('push_token', 'is', null);
    const title = severity === 'severe' ? 'Ernstige melding: conciërge' : `Gemarkeerd lid (${flagCount}e keer)`;
    const body = `${memberEmail || 'Onbekend lid'}: ${reason}`;
    for (const admin of admins || []) {
      await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ to: admin.push_token, title, body, sound: 'default', data: { type: 'chat', memberId } }),
      });
    }
  } catch (e) {
    console.error('Flag notification failed (non-fatal):', e);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: userData, error: userError } = await supabase.auth.getUser(
      authHeader.replace('Bearer ', '')
    );

    if (userError || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
      });
    }

    const memberId = userData.user.id;
    const memberEmail = userData.user.email ?? '';
    const { messages, client } = await req.json();
    // Only app versions that say so can show the card; everything else
    // (including older builds) keeps the confirm-in-words flow.
    const requestCard = client?.requestCard === true;

    if (!Array.isArray(messages) || messages.length === 0) {
      return new Response(JSON.stringify({ error: 'messages is required' }), {
        status: 400,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
      });
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('full_name, title, concierge_notes, preferences, ghost_mode')
      .eq('id', memberId)
      .single();

    const { data: rewards } = await supabase
      .from('rewards')
      .select('title, cost_points')
      .eq('active', true)
      .order('sort_order');

    const rewardsContext = rewards?.length
      ? `\n\nCurrent rewards catalog (use the exact title when calling redeem_reward):\n${rewards
          .map((r: { title: string; cost_points: number }) => `- ${r.title} (${r.cost_points} points)`)
          .join('\n')}`
      : '';

    // Fetched live (unlike VILLA_CATALOG above, which is hand-written) so
    // this never goes stale as boats are added, removed, or repriced.
    // Villas don't change often enough yet to justify the same live-fetch
    // treatment, but this table does. Never reveal the broker or the raw
    // wholesale rate, exactly like villas -- price_from here is already
    // Solace's own marked-up rate.
    const { data: yachts } = await supabase
      .from('yachts')
      .select('name, model, length_m, guests_day, guests_night, cabins, base_harbour, price_from')
      .eq('active', true)
      .order('sort_order');

    const yachtsContext = yachts?.length
      ? `\n\nYachts currently in our network (you know these by name, just like the villas above; never mention a broker or wholesale rate, only the price shown here):\n${yachts
          .map((y: { name: string; model: string; length_m: number | null; guests_day: number | null; guests_night: number | null; cabins: string | null; base_harbour: string | null; price_from: number | null }) => {
            const bits = [y.model];
            if (y.length_m) bits.push(`${y.length_m}m`);
            if (y.guests_day) bits.push(`up to ${y.guests_day} day guests${y.guests_night ? ` / ${y.guests_night} overnight` : ''}`);
            if (y.cabins) bits.push(y.cabins);
            if (y.base_harbour) bits.push(`based in ${y.base_harbour}`);
            if (y.price_from) bits.push(`from €${y.price_from}/day`);
            return `- ${y.name}: ${bits.join(', ')}`;
          })
          .join('\n')}`
      : '';

    // Empty legs are time-sensitive (gone once the flight departs or is
    // booked), so members should hear about a matching one proactively
    // when they mention a relevant route, not just when they ask directly.
    const { data: emptyLegs } = await supabase
      .from('empty_legs')
      .select('origin, destination, departure_at, aircraft, max_passengers, price_from')
      .eq('active', true)
      .gte('departure_at', new Date().toISOString())
      .order('departure_at')
      .limit(15);

    const emptyLegsContext = emptyLegs?.length
      ? `\n\nCurrently available empty leg flights (positioning flights at a reduced rate -- proactively mention one if it matches what a member is asking about, e.g. a similar route or date):\n${emptyLegs
          .map(
            (e: { origin: string; destination: string; departure_at: string; aircraft: string; max_passengers: number | null; price_from: number }) =>
              `- ${e.origin} → ${e.destination}, ${new Date(e.departure_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${e.aircraft}${e.max_passengers ? `, max ${e.max_passengers} pax` : ''}, from €${e.price_from}`
          )
          .join('\n')}`
      : '';

    // Curated highlights shown on the member's home screen -- if a member
    // asks "what's new" or "any current offers", this is what they mean.
    const { data: opportunities } = await supabase
      .from('opportunities')
      .select('title, title_en, description, description_en, tag')
      .eq('active', true)
      .order('sort_order')
      .limit(5);

    const opportunitiesContext = opportunities?.length
      ? `\n\nCurrent highlights shown on the member's home screen (answer with these if asked "what's new" or about current offers; title/description here are Dutch, the _en fields are the English versions, use whichever matches the member's language):\n${opportunities
          .map(
            (o: { title: string; title_en: string | null; description: string | null; description_en: string | null; tag: string }) =>
              `- [${o.tag}] ${o.title}${o.title_en ? ` / ${o.title_en}` : ''}${o.description ? `: ${o.description}` : ''}`
          )
          .join('\n')}`
      : '';

    // Structured preferences the member filled in themselves (Profile >
    // Preferences). Applied to every booking without asking again.
    const PREF_LABELS: Record<string, string> = {
      dietary: 'Dietary / allergies',
      seat_class: 'Preferred seat class',
      hotels: 'Preferred hotels',
      water: 'Water',
      seating: 'Seating',
      always: 'Always mention',
      gender: 'Gender',
      size_height: 'Height (cm)',
      size_weight: 'Weight (kg)',
      size_trouser: 'Trouser size',
      size_tshirt: 'T-shirt size',
      size_shoe_designer: 'Designer shoe size (EU)',
      size_shoe_sport: 'Sport shoe size (EU)',
      metal: 'Preferred metal',
      hat: 'Hat / cap size',
      colours: 'Favourite colours',
      maisons: 'Favourite maisons',
      maisons_other: 'Other favourite maisons',
      style_notes: 'Style notes',
      size_clothing: 'Clothing size',
      size_shoe: 'Shoe size (EU)',
      addr_home: 'Home address',
      addr_hotel: 'Usual hotel',
      addr_office: 'Office address',
      travel: 'Travel',
      fashion: 'Fashion',
      dining: 'Dining',
      home: 'Lifestyle',
    };
    // Two switches the member controls under "What Solène knows".
    const prefsRaw = (profile?.preferences || {}) as Record<string, string>;
    const memoryOff = prefsRaw.solene_memory === 'off';
    const historyOff = prefsRaw.solene_history === 'off';
    const tools = [
      ...TOOLS.filter(
        (tool) => !(memoryOff && tool.name === 'update_member_preferences') && !(requestCard && tool.name === 'log_request')
      ),
      ...(requestCard ? [PROPOSE_TOOL] : []),
    ];
    const prefEntries = Object.entries((profile?.preferences || {}) as Record<string, string>)
      .filter(([k, v]) => PREF_LABELS[k] && typeof v === 'string' && v.trim())
      .map(([k, v]) => `- ${PREF_LABELS[k]}: ${v.trim()}`);
    const prefsContext = prefEntries.length && !memoryOff
      ? `\n\nThe member's own saved preferences (apply them to every relevant booking automatically, without asking again):\n${prefEntries.join('\n')}`
      : '';
    // The member's Muse board: notes and links they saved as inspiration.
    const { data: museRows } = await supabase
      .from('muse_items')
      .select('kind, url, note, category, favorite')
      .eq('member_id', memberId)
      .order('favorite', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(12);
    const museContext = museRows?.length && !memoryOff
      ? `\n\nThe member's Muse board (inspiration they saved for sourcing; favourites first). Draw on it when relevant, never recite it unprompted:\n${museRows
          .map(
            (m: { kind: string; url: string | null; note: string | null; category: string; favorite: boolean }) =>
              `- [${m.category}${m.favorite ? ', favourite' : ''}] ${m.kind === 'image' ? 'image' : m.kind === 'link' ? `link ${m.url}` : ''}${m.note ? ` ${m.note}` : ''}`.trim()
          )
          .join('\n')}`
      : '';
    const ghostContext = profile?.ghost_mode
      ? `\n\nThis member has Ghost Mode on: they value discretion. Never repeat their full name in replies unless they use it first, and note that any booking should be made under initials or a neutral name where the venue allows it.`
      : '';

    const notesContext = memoryOff
      ? '\n\nThe member switched off memory of their taste. Do not claim to remember sizes or preferences and do not save new ones.'
      : profile?.concierge_notes
      ? `\n\nKnown preferences for this member, from past conversations:\n${profile.concierge_notes}`
      : '';

    // A member's chat history spans many separate calls to this function
    // (one per message), so the requestLogged guard below only catches
    // duplicates within a single call. Surface any very recent request so
    // the model doesn't re-log the same trip as the member fills in more
    // detail across several messages.
    const { data: recentRequest } = await supabase
      .from('requests')
      .select('service, created_at')
      .eq('member_id', memberId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const recentRequestContext =
      recentRequest && Date.now() - new Date(recentRequest.created_at).getTime() < 30 * 60 * 1000
        ? `\n\nA request was already logged a few minutes ago in this conversation: "${recentRequest.service}". If the member is just adding more detail to that same request, do not ${requestCard ? 'propose it' : 'call log_request'} again, simply acknowledge it. Only ${requestCard ? 'propose a new one' : 'call log_request again'} if they are clearly describing a separate, distinct booking.`
        : '';

    // So the concierge can actually notice patterns (a member who always
    // flies the same route, always books the same club, tends to request
    // things last-minute) and act on them proactively, not just recall an
    // explicit saved preference. This is read-only context, never recited
    // back verbatim -- the base prompt already tells the model to be a
    // genuinely well-connected concierge, this is what lets it be one for
    // *this* member specifically.
    const { data: history } = await supabase
      .from('requests')
      .select('service, status, created_at')
      .eq('member_id', memberId)
      .eq('hidden_by_member', false)
      .order('created_at', { ascending: false })
      .limit(6);

    const historyContext =
      !historyOff && history && history.length > 0
        ? `\n\nThis member's request history, most recent first (for your own context only, to spot patterns and personalize proactively -- never just list this back at them):\n${history
            .map((r: { service: string; status: string; created_at: string }) => `- ${r.service} (${r.status}, ${new Date(r.created_at).toLocaleDateString('en-GB')})`)
            .join('\n')}`
        : '';

    const basePrompt = BASE_SYSTEM_PROMPT.replace('{{CONFIRM}}', requestCard ? CONFIRM_BY_CARD : CONFIRM_BY_TEXT);
    const SYSTEM_PROMPT = `${basePrompt}\n\n${VILLA_CATALOG}${yachtsContext}${emptyLegsContext}\n\n${buildDateContext()}\n\n${buildAddressInstruction(profile?.full_name, profile?.title)}${notesContext}${prefsContext}${museContext}${ghostContext}${rewardsContext}${historyContext}${recentRequestContext}\n\nReminder: reply in the same language as the member's most recent message below, regardless of what language any names, service titles, or earlier messages above are in. Service and reward titles stored in the system are often Dutch even for English-speaking members; never let that pull your reply into Dutch.`;

    // Confirmed the photo-vision bug: a heavily-tested member account with
    // 12+ accumulated photos in its full history made the model claim it
    // couldn't see any image at all, while the exact same photo alone (or
    // any conversation with only a couple of images) was read correctly
    // every time. This chat has no history cap anywhere else (loadHistory
    // in the app just loads everything ever sent), so a real member's
    // history would eventually hit the same wall too. Cap what actually
    // gets sent to the API to the most recent messages -- plenty of
    // context for a support chat, and keeps image count comfortably low.
    const HISTORY_LIMIT = 30;
    const conversation = messages.slice(-HISTORY_LIMIT);
    let finalText = '';
    // Guards against Claude calling the same logging tool twice within
    // one exchange (e.g. re-confirming after an earlier round already
    // succeeded), which would otherwise create duplicate request rows.
    let requestLogged = false;
    let changeRequestLogged = false;
    let proposal: ReturnType<typeof cleanProposal> = null;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 4096,
          // Extended thinking: the model reasons privately (checking
          // constraints like a stated passenger limit, weighing what the
          // history context implies) before it writes the reply or picks a
          // tool. The thinking block is never shown to the member -- only
          // the `text` blocks below ever reach them -- but it measurably
          // improves multi-constraint replies. The whole content array
          // (thinking block included) is replayed back into `conversation`
          // below exactly as returned, which is what the API requires to
          // keep thinking valid across a tool-use round trip.
          //
          // claude-sonnet-5 removed the fixed-budget form
          // (`{type: 'enabled', budget_tokens}` now 400s) in favor of
          // adaptive thinking, where the model paces its own reasoning;
          // `effort: 'low'` keeps this route's cost/latency close to the
          // old 2048-token budget instead of the model's 'high' default.
          thinking: { type: 'adaptive' },
          output_config: { effort: 'low' },
          system: SYSTEM_PROMPT,
          messages: conversation,
          tools,
          // Only one tool result is sent back per round below.
          tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        }),
      });

      if (!anthropicRes.ok) {
        const errText = await anthropicRes.text();
        console.error('Anthropic API error:', errText);
        return new Response(JSON.stringify({ error: 'Concierge is unavailable right now.' }), {
          status: 502,
          headers: { ...corsHeaders, 'content-type': 'application/json' },
        });
      }

      const data = await anthropicRes.json();
      const toolUseBlock = data.content?.find((b: { type: string }) => b.type === 'tool_use');
      const textBlocks = (data.content ?? [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text)
        .join('\n');

      if (!toolUseBlock) {
        finalText = textBlocks;
        break;
      }

      let toolResultContent = 'Done.';

      if (toolUseBlock.name === 'propose_request' && requestCard) {
        proposal = cleanProposal(toolUseBlock.input as Record<string, unknown>);
        toolResultContent = proposal
          ? 'The card is on screen. Nothing has been sent yet. Ask the member to check it and tap Confirm.'
          : 'No card shown: service is required.';
      } else if (toolUseBlock.name === 'log_request' && !requestCard) {
        if (requestLogged) {
          toolResultContent = 'Already logged earlier in this conversation. Do not log it again, just tell the member it is taken care of.';
        } else {
          const { service, notes, urgent, category } = toolUseBlock.input as {
            service: string;
            notes: string;
            urgent?: boolean;
            category: string;
          };

          // A redeemed "priority" reward silently did nothing before this:
          // spend the points, no actual effect on how the request was
          // handled. A banked single-use credit or an active 3-month
          // priority window now really does flag the next request urgent,
          // same treatment as a member-stated "spoed".
          const { data: priorityProfile } = await supabase
            .from('profiles')
            .select('priority_credits, priority_until')
            .eq('id', memberId)
            .single();
          const hasPriorityWindow = !!priorityProfile?.priority_until && new Date(priorityProfile.priority_until) > new Date();
          const hasPriorityCredit = (priorityProfile?.priority_credits || 0) > 0;

          // Claim the credit atomically BEFORE deciding grantedPriority, not
          // after: reading priority_credits then writing back
          // (currentValue - 1) is a read-then-write race -- two requests
          // fired close together could both read the same last credit and
          // both get priority for it. The gt('priority_credits', 0) guard is
          // checked against the row's live value at the moment each update
          // actually locks it, so only one concurrent claim can ever
          // succeed; the other affects zero rows and correctly falls back
          // to "no credit available".
          let creditConsumed = false;
          if (!urgent && !hasPriorityWindow && hasPriorityCredit) {
            const { data: claimed } = await supabase
              .from('profiles')
              .update({ priority_credits: priorityProfile!.priority_credits - 1 })
              .eq('id', memberId)
              .gt('priority_credits', 0)
              .select('id');
            creditConsumed = !!claimed?.length;
          }
          const grantedPriority = !urgent && (hasPriorityWindow || creditConsumed);

          const { error: insertError } = await supabase.from('requests').insert({
            member_id: memberId,
            service,
            notes,
            status: 'review',
            is_urgent: !!urgent || grantedPriority,
            category,
          });
          if (insertError && creditConsumed) {
            // Refund: the credit was already claimed but the request never
            // actually got logged, so the member shouldn't be out a credit.
            await supabase
              .from('profiles')
              .update({ priority_credits: priorityProfile!.priority_credits })
              .eq('id', memberId);
          }
          toolResultContent = insertError
            ? `Could not log the request: ${insertError.message}`
            : grantedPriority
            ? 'Request logged for the team to review, with priority handling applied from a redeemed reward.'
            : 'Request logged for the team to review.';
          if (!insertError) {
            requestLogged = true;
            await notifyStaff(service, notes, memberEmail, !!urgent || grantedPriority);
          }
        }
      } else if (toolUseBlock.name === 'check_request_status') {
        const { data: reqs } = await supabase
          .from('requests')
          .select('service, status, created_at')
          .eq('member_id', memberId)
          .order('created_at', { ascending: false })
          .limit(10);

        if (!reqs || !reqs.length) {
          toolResultContent = 'This member has no requests yet.';
        } else {
          const statusLabel: Record<string, string> = {
            review: 'in review',
            confirmed: 'confirmed',
            done: 'completed',
          };
          toolResultContent = reqs
            .map((r: { service: string; status: string }) => `- ${r.service}: ${statusLabel[r.status] ?? r.status}`)
            .join('\n');
        }
      } else if (toolUseBlock.name === 'check_points_balance') {
        const { data: p } = await supabase
          .from('profiles')
          .select('points_balance, points_lifetime')
          .eq('id', memberId)
          .single();
        const balance = p?.points_balance ?? 0;
        const lifetime = p?.points_lifetime ?? 0;
        toolResultContent = `Balance: ${balance} points. ${describeTier(lifetime)}`;
      } else if (toolUseBlock.name === 'redeem_reward') {
        const { reward_title } = toolUseBlock.input as { reward_title: string };
        const { data: reward } = await supabase
          .from('rewards')
          .select('id, title, cost_points, effect')
          .eq('active', true)
          .ilike('title', reward_title)
          .maybeSingle();

        if (!reward) {
          toolResultContent = `Could not find an active reward matching "${reward_title}". Ask the member to pick one from the current catalog.`;
        } else {
          const { error: redeemError } = await supabase.rpc('redeem_reward_for_member', {
            member_uuid: memberId,
            reward_uuid: reward.id,
          });
          if (redeemError) {
            toolResultContent = `Redemption failed: ${redeemError.message}`;
          } else {
            const { data: p } = await supabase.from('profiles').select('points_balance').eq('id', memberId).single();
            toolResultContent = `Redeemed successfully. New balance: ${p?.points_balance ?? 0} points.`;
            // Most rewards need an actual human follow-up (a call, a dossier,
            // applying priority) -- redemption used to be silent on the staff
            // side, so nothing ever happened after a member cashed one in.
            const followUp =
              reward.effect === 'priority_single' || reward.effect === 'priority_3mo'
                ? 'Wordt automatisch toegepast op de eerstvolgende aanvraag van dit lid.'
                : 'Vereist actie van het team.';
            await notifyStaff(
              `Beloning ingewisseld: ${reward.title}`,
              `${memberEmail || 'Een lid'} heeft "${reward.title}" ingewisseld voor ${reward.cost_points} punten. ${followUp}`,
              memberEmail,
              false
            );
          }
        }
      } else if (toolUseBlock.name === 'flag_change_request') {
        if (changeRequestLogged) {
          toolResultContent = 'Already logged earlier in this conversation. Do not log it again, just tell the member it is taken care of.';
        } else {
          const { original_service, change_details } = toolUseBlock.input as {
            original_service: string;
            change_details: string;
          };
          const service = `Wijziging/annulering: ${original_service}`;
          const { error: insertError } = await supabase.from('requests').insert({
            member_id: memberId,
            service,
            notes: change_details,
            status: 'review',
            is_urgent: true,
            category: 'other',
          });
          toolResultContent = insertError
            ? `Could not log the change request: ${insertError.message}`
            : 'Change request logged for the team.';
          if (!insertError) {
            changeRequestLogged = true;
            await notifyStaff(service, change_details, memberEmail, true);
          }
        }
      } else if (toolUseBlock.name === 'update_member_preferences' && !memoryOff) {
        const { preference_summary } = toolUseBlock.input as { preference_summary: string };
        const { data: p } = await supabase.from('profiles').select('concierge_notes').eq('id', memberId).single();
        const updated = p?.concierge_notes ? `${p.concierge_notes}\n- ${preference_summary}` : `- ${preference_summary}`;
        const { error: updateError } = await supabase
          .from('profiles')
          .update({ concierge_notes: updated })
          .eq('id', memberId);
        toolResultContent = updateError ? 'Could not save preference.' : 'Preference saved.';
      } else if (toolUseBlock.name === 'flag_member_conduct') {
        const { reason, severity } = toolUseBlock.input as { reason: string; severity: 'warning' | 'severe' };
        const { count: priorCount } = await supabase
          .from('member_flags')
          .select('id', { count: 'exact', head: true })
          .eq('member_id', memberId);
        await supabase.from('member_flags').insert({ member_id: memberId, reason, severity });

        // Severe conduct always goes to staff immediately regardless of
        // history; a first-time warning only escalates once there's a
        // pattern (this member has been flagged before), so staff isn't
        // paged for every single boundary-pushing message.
        if (severity === 'severe' || (priorCount || 0) > 0) {
          await notifyStaffOfFlag(supabase, memberEmail, reason, severity, (priorCount || 0) + 1, memberId);
        }

        toolResultContent =
          'Flagged for staff review. Tell the member firmly but professionally, in their own language, that this is not appropriate for Solace Executive and that repeated violations can result in losing access to their membership. Do not apologize on their behalf or continue the topic.';
      }

      conversation.push({ role: 'assistant', content: data.content });
      conversation.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: toolUseBlock.id,
            content: toolResultContent,
          },
        ],
      });

      if (textBlocks) finalText = textBlocks;
    }

    // With a card and no words, the app shows its own line in the member's language.
    const body = proposal ? { reply: finalText, proposal } : { reply: finalText || 'One moment.' };
    return new Response(JSON.stringify(body), {
      headers: { ...corsHeaders, 'content-type': 'application/json' },
    });
  } catch (err) {
    console.error('concierge-chat error:', err);
    return new Response(JSON.stringify({ error: 'Something went wrong.' }), {
      status: 500,
      headers: { ...corsHeaders, 'content-type': 'application/json' },
    });
  }
});
