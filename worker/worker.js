// Cloudflare Worker for the check-in form at kingkongkav.com/checkin
// Lives at https://api.kingkongkav.com
//
// GET  /?client=<Clients page ID>  -> { name, goals, since, lastGoal }
// POST /  (JSON from the form)       -> saves one row to the Check-ins database
//
// The Notion key is NOT in this file. Add it in Cloudflare as a secret
// named NOTION_KEY (Worker > Settings > Variables and Secrets > Add > Secret).

const CLIENTS_DB = "3d10da4d-970f-80f0-a5e4-f03513372db8";
const CHECKINS_DB = "4400da4d-970f-814e-abcc-fad028052397";
const ALLOWED_ORIGINS = ["https://kingkongkav.com", "https://www.kingkongkav.com", "https://kingkongkav.github.io"];
const NOTION_VERSION = "2022-06-28";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.NOTION_KEY) return reply({ ok: false, error: "The form isn't connected yet." }, 500);

    const notion = async (path, method = "GET", body) => {
      const r = await fetch("https://api.notion.com/v1/" + path, {
        method,
        headers: {
          Authorization: "Bearer " + env.NOTION_KEY,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!r.ok) throw new Error("Notion " + r.status);
      return r.json();
    };

    // Only accept page IDs that belong to the Clients database.
    const getClient = async (raw) => {
      const id = String(raw || "").replace(/[^0-9a-fA-F]/g, "");
      if (id.length !== 32) return null;
      const page = await notion("pages/" + id).catch(() => null);
      const parent = page && page.parent && page.parent.database_id;
      if (!parent || parent.replace(/-/g, "") !== CLIENTS_DB.replace(/-/g, "")) return null;
      return page;
    };
    const firstName = (page) => {
      const t = Object.values(page.properties).find((p) => p.type === "title");
      return ((t && t.title.map((x) => x.plain_text).join("")) || "").trim().split(/\s+/)[0] || "";
    };

    try {
      if (request.method === "GET") {
        const page = await getClient(new URL(request.url).searchParams.get("client"));
        if (!page) return reply({ ok: false, error: "Unknown client" }, 404);
        const p = page.properties;
        const goals = (p["Goal"] && p["Goal"].multi_select || []).map((o) => o.name);
        const since = (p["Last Program Update"] && p["Last Program Update"].date && p["Last Program Update"].date.start)
          || (p["Start Date"] && p["Start Date"].date && p["Start Date"].date.start) || "";
        const last = await notion("databases/" + CHECKINS_DB + "/query", "POST", {
          filter: { property: "Client", relation: { contains: page.id } },
          sorts: [{ timestamp: "created_time", direction: "descending" }],
          page_size: 1,
        });
        const row = last.results[0];
        const lastGoal = row ? (row.properties["Next phase goal"].rich_text || []).map((x) => x.plain_text).join("") : "";
        return reply({ ok: true, name: firstName(page), goals, since: since.slice(0, 10), lastGoal });
      }

      if (request.method === "POST") {
        const raw = await request.text();
        if (raw.length > 50000) return reply({ ok: false, error: "That's too long to send." }, 413);
        const d = JSON.parse(raw);
        const page = await getClient(d.client);
        if (!page) return reply({ ok: false, error: "This link isn't recognised. Ask Kavan for your personal link." }, 404);

        const text = (v) => {
          const s = Array.isArray(v) ? v.filter(Boolean).join("\n") : String(v == null ? "" : v);
          return { rich_text: s ? [{ text: { content: s.slice(0, 2000) } }] : [] };
        };
        const num = (v) => ({ number: v === "" || v == null || isNaN(+v) ? null : +v });
        const pick = (v, options) => ({ select: options.includes(v) ? { name: v } : null });
        const today = new Date().toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "Australia/Sydney" });

        await notion("pages", "POST", {
          parent: { database_id: CHECKINS_DB },
          properties: {
            "Check-in": { title: [{ text: { content: firstName(page) + " · " + today } }] },
            "Client": { relation: [{ id: page.id }] },
            "Review": pick(/year/i.test(d.review || "") || d.yearGoals || d.yearActions ? "Year" : "Regular", ["Regular", "Year"]),
            "Last goal": text(d.lastGoal),
            "Last goal result": pick(d.lastResult, ["Nailed it", "Partly", "Not yet", "It changed"]),
            "Last goal note": text(d.lastNote),
            "Satisfaction": num(d.satisfaction),
            "Wins": text(d.wins),
            "Harder than expected": text(d.hard),
            "After a session": pick(d.afterFeel, ["Drained", "Flat", "Good", "Energised"]),
            "More or less": text(d.more),
            "Sessions even better": text(d.differently),
            "Year": num(d.year),
            "Year goals": text(d.yearGoals),
            "Year actions": text(d.yearActions),
            "Next phase goal": text(d.next),
            "Confidence": num(d.confidence),
            "Confidence why": text(d.why),
            "Support wanted": text(d.support),
            "Looking forward to": text(d.forward),
            "Days a week": num(d.days),
            "Time away": text(d.away),
            "Recommend": num(d.recommend),
            "Testimonial": text(d.testimonial),
            "OK to share testimonial": { checkbox: d.testimonialShare === true || d.testimonialShare === "yes" || d.testimonialShare === "on" },
            "Anything else": text(d.else),
          },
        });
        return reply({ ok: true });
      }

      return reply({ ok: false, error: "Not allowed" }, 405);
    } catch (e) {
      return reply({ ok: false, error: "That didn't send. Please try again." }, 502);
    }
  },
};
