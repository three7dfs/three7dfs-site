// Three7 DFS website: the files are served as they are; this code only answers /api/me
// (and /api/portal, and /api/subscribe for the free email list),
// the Premium check for the optimizer pages. It asks Supabase who the signed-in member is,
// then asks Stripe whether that email has an active Premium subscription (the same rule
// as the Shiny apps). The Stripe key is a Cloudflare secret (STRIPE_SECRET_KEY), so it
// never reaches the browser.
const PREMIUM_STATUSES = ["active", "trialing", "past_due"];   // past_due: Stripe is retrying a card
const CACHE_SECS = 600;                                        // remember a member's status 10 min

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/me") return me(request, env, ctx, url);
    if (url.pathname === "/api/portal" && request.method === "POST") return portal(request, env, url);
    if (url.pathname === "/api/subscribe" && request.method === "POST") return subscribe(request, env, ctx, url);
    return env.ASSETS.fetch(request);
  }
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

// who is signed in? (Supabase checks the token, so it can't be faked from the browser)
async function signedInEmail(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return "";
  const u = await fetch(env.SUPABASE_URL + "/auth/v1/user", { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + token } });
  if (!u.ok) return "";
  const user = await u.json();
  return String(user.email || "").trim().toLowerCase();
}

// "Manage subscription": a Stripe customer-portal session for the signed-in member, so they
// land straight in their own billing page with no second email check
async function portal(request, env, url) {
  const email = await signedInEmail(request, env);
  if (!email) return json({ error: "Sign in first" }, 401);
  if (!env.STRIPE_SECRET_KEY) return json({ error: "Not set up" }, 500);
  try {
    const customers = (await stripe("customers?limit=10&email=" + encodeURIComponent(email), env)).data || [];
    let pick = null;
    for (const cu of customers) {          // the customer that holds the Premium subscription, else the newest
      if (await customerHasPremium(cu.id, env)) { pick = cu; break; }
    }
    pick = pick || customers[0];
    if (!pick) return json({ error: "No subscription found for " + email }, 404);
    let back = "https://" + url.host + "/";
    try { const b = new URL(request.headers.get("Referer") || ""); if (b.host === url.host) back = b.origin + b.pathname + b.search; } catch (e) {}
    const r = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST", headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ customer: pick.id, return_url: back }) });
    const j = await r.json();
    if (!r.ok || !j.url) return json({ error: (j.error && j.error.message) || "Stripe " + r.status }, 502);
    return json({ url: j.url });
  } catch (e) {
    return json({ error: "Couldn't reach Stripe" }, 502);
  }
}

// Free email list ("Get the top values by email"): checks the address, then hands it to the
// join_email_list function in Supabase (email_list_setup.sql), which can only ADD to the list.
async function subscribe(request, env, ctx, url) {
  let b;
  try { b = await request.json(); } catch (e) { return json({ error: "Something went wrong. Try again." }, 400); }
  if (b && b.website) return json({ ok: true });          // hidden field only bots fill in: pretend it worked
  const email = String((b && b.email) || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return json({ error: "That doesn't look like an email address." }, 400);
  const sports = [...new Set((Array.isArray(b.sports) ? b.sports : []).map(String).filter(x => x === "nba" || x === "nfl"))];
  if (!sports.length) return json({ error: "Pick NBA, NFL or both." }, 400);
  let source = "";
  try { const r = new URL(request.headers.get("Referer") || ""); if (r.host === url.host) source = r.pathname; } catch (e) {}
  // a light brake on scripts: one signup per visitor every 20 seconds
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const key = new Request("https://signup-limit.three7dfs.com/" + encodeURIComponent(ip));
  if (ip && await caches.default.match(key)) return json({ error: "One moment, then try again." }, 429);
  if (ip) ctx.waitUntil(caches.default.put(key, new Response("1", { headers: { "Cache-Control": "max-age=20" } })));
  try {
    const r = await fetch(env.SUPABASE_URL + "/rest/v1/rpc/join_email_list", {
      method: "POST",
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + env.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ p_email: email, p_sports: sports, p_source: source }) });
    if (!r.ok) return json({ error: "Couldn't save that right now. Try again in a minute." }, 502);
  } catch (e) {
    return json({ error: "Couldn't save that right now. Try again in a minute." }, 502);
  }
  return json({ ok: true });
}

// Free week: between FREE_FROM and FREE_UNTIL (wrangler.jsonc, e.g. "2026-11-25T00:00:00-05:00")
// everyone gets everything with no sign-in, and the pages show FREE_NOTE. Outside it, PAYWALL decides.
function freeWeek(env) {
  if (!env.FREE_UNTIL) return null;
  const now = Date.now(), from = env.FREE_FROM ? Date.parse(env.FREE_FROM) : 0, until = Date.parse(env.FREE_UNTIL);
  if (!(until > now) || !(now >= (from || 0))) return null;
  return { until: env.FREE_UNTIL, note: env.FREE_NOTE || "Free this week" };
}

async function me(request, env, ctx, url) {
  const free = freeWeek(env);
  const out = { paywall: env.PAYWALL === "on" && !free, free, paywallAfter: env.PAYWALL === "on", sb: env.SUPABASE_URL, anon: env.SUPABASE_ANON_KEY,
                pay: env.STRIPE_PAYMENT_LINK || "", portal: env.STRIPE_PORTAL_LINK || "", signedIn: false, premium: false };
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return json(out);

  // who is this? Supabase checks the token, so it can't be faked from the browser
  const u = await fetch(env.SUPABASE_URL + "/auth/v1/user", { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + token } });
  if (!u.ok) {                                     // expired or bad token: signed out
    // tell the page whether Supabase REJECTED the sign-in (then it's forgotten) or just had a
    // hiccup (then the page keeps it and tries again next visit)
    out.tokenRejected = u.status >= 400 && u.status < 500 && u.status !== 429;
    return json(out);
  }
  const user = await u.json();
  const email = String(user.email || "").trim().toLowerCase();
  if (!email) return json(out);
  out.signedIn = true; out.email = email;

  // Premium? remembered for 10 minutes; ?fresh=1 ("Just subscribed? Check again") always asks Stripe
  const cache = caches.default;
  const key = new Request("https://premium-cache.three7dfs.com/" + encodeURIComponent(email));
  if (url.searchParams.get("fresh") !== "1") {
    const hit = await cache.match(key);
    if (hit) { out.premium = (await hit.text()) === "1"; return json(out); }
  }
  if (!env.STRIPE_SECRET_KEY) { out.error = "Premium check isn't set up yet"; return json(out); }
  try {
    out.premium = await stripeIsActive(email, env);
  } catch (e) {
    out.error = "Couldn't reach Stripe"; return json(out, 502);
  }
  // only Premium is remembered: someone who just paid is never shown an old "Free"
  if (out.premium) ctx.waitUntil(cache.put(key, new Response("1", { headers: { "Cache-Control": "max-age=" + CACHE_SECS } })));
  return json(out);
}

async function stripe(path, env) {
  const r = await fetch("https://api.stripe.com/v1/" + path, { headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY } });
  if (!r.ok) throw new Error("Stripe " + r.status);
  return r.json();
}

// does this Stripe customer hold an active subscription to the Premium product?
async function customerHasPremium(id, env) {
  const subs = (await stripe("subscriptions?status=all&limit=20&customer=" + encodeURIComponent(id), env)).data || [];
  for (const s of subs) {
    if (!PREMIUM_STATUSES.includes(s.status)) continue;
    if (!env.STRIPE_PRODUCT_ID) return true;
    const products = ((s.items && s.items.data) || []).map(it => {
      const p = it.price && it.price.product; return typeof p === "object" && p ? p.id : p;
    });
    if (products.includes(env.STRIPE_PRODUCT_ID)) return true;
  }
  return false;
}

// any Stripe customer with this email holding an active subscription to the Premium product
async function stripeIsActive(email, env) {
  const customers = (await stripe("customers?limit=10&email=" + encodeURIComponent(email), env)).data || [];
  for (const cu of customers) if (await customerHasPremium(cu.id, env)) return true;
  return false;
}
