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
const PHASES_DB = "4400da4d-970f-810e-b1e6-c84c84ca81bb";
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
      if (!r.ok) {
        // Shows in Cloudflare: checkin-api > Observability > Logs. No answers or keys are logged.
        const err = await r.json().catch(() => ({}));
        console.log("Notion error", r.status, err.code || "", err.message || "");
        throw new Error("Notion " + r.status);
      }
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

    // The client's phases with a given status, newest first.
    const phases = (page, status) => notion("databases/" + PHASES_DB + "/query", "POST", {
      filter: { and: [
        { property: "Client", relation: { contains: page.id } },
        { property: "Status", select: { equals: status } },
      ] },
      sorts: [{ property: "Number", direction: "descending" }],
      page_size: 1,
    }).then((r) => r.results[0] || null);

    // Rich text from Notion, made safe to write back (plain text with formatting kept).
    const rt = (arr) => (arr || []).map((t) => ({
      type: "text",
      text: { content: (t.plain_text || "").slice(0, 2000), link: t.href ? { url: t.href } : null },
      annotations: t.annotations,
    }));
    const kids = async (id) => {
      const out = [];
      let cursor;
      for (let i = 0; i < 5; i++) {
        const r = await notion("blocks/" + id + "/children?page_size=100" + (cursor ? "&start_cursor=" + cursor : ""));
        out.push(...r.results);
        if (!r.has_more) break;
        cursor = r.next_cursor;
      }
      return out;
    };
    // Copies the bullets under a heading (e.g. "Phase Goal" or "Goals & Motivation"), two levels deep.
    const goalSection = async (pg, heading) => {
      const blocks = await kids(pg.id);
      const isHead = (b) => /^heading_[123]$/.test(b.type);
      const start = blocks.findIndex((b) => isHead(b) && heading.test(rt(b[b.type].rich_text).map((t) => t.text.content).join("")));
      if (start < 0) return [];
      const copy = async (b, depth) => {
        if (!["bulleted_list_item", "numbered_list_item", "to_do", "paragraph"].includes(b.type)) return null;
        const out = { object: "block", type: b.type, [b.type]: { rich_text: rt(b[b.type].rich_text) } };
        if (b.type === "to_do") out.to_do.checked = false;
        if (b.has_children && depth < 2) {
          const c = (await Promise.all((await kids(b.id)).map((x) => copy(x, depth + 1)))).filter(Boolean);
          if (c.length) out[b.type].children = c;
        }
        return out;
      };
      const out = [];
      for (const b of blocks.slice(start + 1)) {
        if (isHead(b)) break;
        if (b.type === "paragraph" && !b.has_children && !rt(b.paragraph.rich_text).length) continue;
        if (b.type !== "bulleted_list_item" && b.type !== "numbered_list_item") continue;
        const c = await copy(b, 1);
        if (c) out.push(c);
      }
      return out;
    };
    // The new phase: Phase Goal (copied), the client's check-in answers, then the to-dos.
    const nextPhase = (page, cur, checkin, d, Q, clean, goalBlocks) => {
      const n = ((cur && cur.properties["Number"] && cur.properties["Number"].number) || 0) + 1;
      const para = (t, bold) => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ text: { content: t }, annotations: { bold: !!bold } }] } });
      const h2 = (t) => ({ object: "block", type: "heading_2", heading_2: { rich_text: [{ text: { content: t } }] } });
      const li = (t) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ text: { content: t.slice(0, 2000) } }] } });
      const todo = (t) => ({ object: "block", type: "to_do", to_do: { rich_text: [{ text: { content: t } }], checked: false } });
      const fromForm = [];
      const add = (label, v) => { const s = clean(v); if (s) fromForm.push(li(label + ": " + s.replace(/\n+/g, " · "))); };
      add("Next phase goal", d.next);
      add("Goals for " + (d.year || "next year"), d.yearGoals);
      add("Actions", d.yearActions);
      add("Satisfaction (0 to 10)", d.satisfaction);
      add("Confidence (1 to 10)", d.confidence);
      add("What's behind the confidence", d.why);
      add("Days a week", d.days);
      add("Time away", d.away);
      add("Support wanted", d.support);
      add("More or less", d.more);
      add("Harder than expected", d.hard);
      add("After a session", d.afterFeel);
      const cg = cur && cur.properties["Goal"] ? cur.properties["Goal"].multi_select.map((o) => ({ name: o.name })) : [];
      const pageGoal = page.properties["Goal"] ? page.properties["Goal"].multi_select.map((o) => ({ name: o.name })) : [];
      return {
        parent: { database_id: PHASES_DB },
        properties: {
          "Phase": { title: [{ text: { content: firstName(page) + " · Phase " + n } }] },
          "Client": { relation: [{ id: page.id }] },
          "Number": { number: n },
          "Status": { select: { name: "Planning" } },
          "Goal": { multi_select: cur ? cg : pageGoal },
        },
        children: [
          h2("Phase Goal"),
          para(cur ? "Copied from the last phase. Update it after the review session." : "Copied from Goals & Motivation on the client page. Update it after the review session."),
          ...(goalBlocks.length ? goalBlocks : [li("Primary goal:"), li("Secondary goal:"), li("Measure / timeline:"), li("Why this matters:")]),
          h2("From the check-in"),
          { object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "mention", mention: { page: { id: checkin.id } } }] } },
          ...(fromForm.length ? fromForm : [para("No planning answers this time.")]),
          h2("Building this phase"),
          para("Before the review session", true),
          todo("Read their check-in"),
          todo("Note one or two things to explore, in their own words"),
          para("In the session", true),
          todo("Talk through the check-in together"),
          todo("Agree the goal and focus for the new phase"),
          para("After the session", true),
          todo("Fill in Phase Goal, Goal tags and Focus"),
          todo("Update the program in Hevy"),
          todo("Set Start and Weeks, and mark this phase Current"),
          todo("Mark the old phase Done and set its End date"),
        ].slice(0, 100),
      };
    };

    try {
      if (request.method === "GET") {
        const page = await getClient(new URL(request.url).searchParams.get("client"));
        if (!page) return reply({ ok: false, error: "Unknown client" }, 404);
        const p = page.properties;
        // Goals and dates come from the current phase; Clients is the fallback.
        const cur = await phases(page, "Current");
        const ph = cur ? cur.properties : {};
        const phaseGoals = (ph["Goal"] && ph["Goal"].multi_select || []).map((o) => o.name);
        const goals = phaseGoals.length ? phaseGoals : (p["Goal"] && p["Goal"].multi_select || []).map((o) => o.name);
        const since = (ph["Start"] && ph["Start"].date && ph["Start"].date.start)
          || (p["Last Program Update"] && p["Last Program Update"].date && p["Last Program Update"].date.start)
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

        // Written answers go in the page body, under each question as the form asks it.
        const Q = [
          ["lastGoal", "Your goal from last time"],
          ["lastNote", "How did you go with your goal? (note)"],
          ["wins", "What have been your biggest wins?"],
          ["hard", "What's been harder than expected, or got in the way?"],
          ["more", "Anything you'd like more or less of?"],
          ["differently", "What would make our sessions even better for you?"],
          ["yearGoals", "What goals do you have for " + (d.year || "next year") + "?"],
          ["yearActions", "What actions will you need to take to achieve these goals?"],
          ["why", "Confidence: what's behind your number?"],
          ["support", "What support would you like from me?"],
          ["forward", "What are you looking forward to?"],
          ["away", "Any time away coming up?"],
          ["else", "Anything else on your mind?"],
        ];
        // Answers kept as columns, or not shown in the body.
        const COLUMNS = ["client", "review", "lastResult", "satisfaction", "afterFeel", "next", "confidence", "days", "recommend", "testimonial", "testimonialShare", "year", "website"];
        const clean = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String).join("\n") : v == null ? "" : String(v)).trim().slice(0, 2000);
        const bullets = (s) => s.split(/\n+/).filter(Boolean).map((line) => ({
          object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ text: { content: line.slice(0, 2000) } }] },
        }));
        const children = [];
        const add = (q, ans) => {
          // A bold line, smaller than a heading (Notion's API offers headings 1 to 3 only).
          children.push({ object: "block", type: "paragraph", paragraph: { rich_text: [{ text: { content: q }, annotations: { bold: true } }] } });
          children.push(...bullets(ans));
        };
        for (const [k, q] of Q) { const ans = clean(d[k]); if (ans) add(q, ans); }
        // Safety net: anything the Worker doesn't know yet still gets saved.
        const known = new Set([...COLUMNS, ...Q.map(([k]) => k)]);
        const extra = Object.keys(d).filter((k) => !known.has(k) && clean(d[k])).map((k) => k + ": " + clean(d[k]));
        if (extra.length) add("Other answers", extra.join("\n"));

        const cur = await phases(page, "Current");
        const checkin = await notion("pages", "POST", {
          parent: { database_id: CHECKINS_DB },
          properties: {
            "Check-in": { title: [{ text: { content: firstName(page) + " · " + today } }] },
            "Client": { relation: [{ id: page.id }] },
            "Phase": { relation: cur ? [{ id: cur.id }] : [] },
            "Review": pick(/year/i.test(d.review || "") || clean(d.yearGoals) || clean(d.yearActions) ? "Year" : "Regular", ["Regular", "Year"]),
            "Last goal result": pick(d.lastResult, ["Nailed it", "Partly", "Not yet", "It changed"]),
            "Satisfaction": num(d.satisfaction),
            "After a session": pick(d.afterFeel, ["Drained", "Flat", "Good", "Energised"]),
            "Next phase goal": text(d.next),
            "Confidence": num(d.confidence),
            "Days a week": num(d.days),
            "Recommend": num(d.recommend),
            "Testimonial": text(d.testimonial),
            "OK to share testimonial": { checkbox: d.testimonialShare === true || d.testimonialShare === "yes" || d.testimonialShare === "on" },
          },
          children: children.slice(0, 100),
        });

        // Start the next phase (Planning), unless one is already waiting.
        if (!(await phases(page, "Planning"))) {
          await notion("pages", "POST", nextPhase(page, cur, checkin, d, Q, clean, await goalSection(cur || page, cur ? /phase goal/i : /goals\s*&\s*motivation/i)));
        }
        return reply({ ok: true });
      }

      return reply({ ok: false, error: "Not allowed" }, 405);
    } catch (e) {
      return reply({ ok: false, error: "That didn't send. Please try again." }, 502);
    }
  },
};
