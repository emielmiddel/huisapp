/* Netlify Scheduled Function — draait elk uur ("0 * * * *" in netlify.toml).
   Rekent zelf de actuele Europe/Amsterdam-tijd uit (geen tijdzone-gevoelige
   cron-syntax nodig, dus geen gedoe met de overgang naar/uit zomertijd) en
   verstuurt vier vaste momenten:
   - vrijdag  9:00  "plan je weekend" (alleen als er nog iets te plannen is)
   - vrijdag 20:00  herinnering als de planning dan nog niet rond is
   - zaterdag 20:00 check-in: hoeveel staat er nog open voor dit weekend?
   - zondag  19:00  check-in: alles afgerond, of nog iets te doen / weekend afsluiten?

   Let op: Netlify blokkeert directe/handmatige aanroepen van een functie die
   hier een "schedule" voor heeft — test 'm daarom niet rechtstreeks, gebruik
   de losse test-push.js-functie (of Netlify's eigen "Trigger function"-knop
   in de Functions-tab) om te testen of pushmeldingen werken.

   Benodigde Netlify-omgevingsvariabelen (alleen de VAPID-sleutels zijn geheim;
   de Supabase-publishable-key staat net als in de rest van de app gewoon in de code):
   - VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (bv. "mailto:jij@example.com")
*/
const webpush = require("web-push");
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = "https://ohrbwqfatksamldgjimj.supabase.co";
const SUPABASE_KEY = "sb_publishable_NaQ8FBOQLQFc6qhIYRN4vw_zeO5YmDN";

const FREQ_REGELS = {
  "Wekelijks": { interval: 7, waarschuwing: 2 },
  "Tweewekelijks": { interval: 14, waarschuwing: 4 },
  "Maandelijks": { interval: 30, waarschuwing: 7 },
  "3-maandelijks": { interval: 90, waarschuwing: 30 },
  "Halfjaarlijks": { interval: 182, waarschuwing: 60 },
  "Jaarlijks": { interval: 365, waarschuwing: 90 },
  "5-jaarlijks": { interval: 1825, waarschuwing: 365 }
};

function amsterdamNu() {
  const delen = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Amsterdam",
    weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false
  }).formatToParts(new Date());
  const map = {};
  delen.forEach(d => { map[d.type] = d.value; });
  return {
    weekdag: map.weekday,            // "Mon".."Sun"
    datum: `${map.year}-${map.month}-${map.day}`,
    uur: map.hour === "24" ? 0 : parseInt(map.hour, 10)
  };
}

function heeftWeekendplanningNodig(taak) {
  if (taak.dit_weekend || taak.volgende_week) return false;
  if (taak.frequentie === "Eenmalig") {
    if (taak.voltooid) return false;
    if (!taak.gepland_op) return true;
    return new Date(taak.gepland_op) < new Date(new Date().toDateString());
  }
  if (taak.frequentie === "Onbekend") return false;
  if (taak.uitgesteld_tot && new Date(taak.uitgesteld_tot) >= new Date(new Date().toDateString())) return false;
  const regel = FREQ_REGELS[taak.frequentie] || FREQ_REGELS["Maandelijks"];
  const laatst = new Date(taak.laatst_gedaan);
  const volgende = new Date(laatst.getTime() + regel.interval * 86400000);
  const waarschuwing = new Date(volgende.getTime() - regel.waarschuwing * 86400000);
  const vandaag = new Date();
  return vandaag >= waarschuwing; // "binnenkort" of "te laat"
}

async function verstuurAanAllen(db, payload) {
  const { data: abonnementen, error } = await db.from("push_subscriptions").select("*");
  if (error) { console.error("verstuurAanAllen: kon push_subscriptions niet laden:", error.message); return; }
  if (!abonnementen || abonnementen.length === 0) {
    console.log("verstuurAanAllen: geen pushabonnementen gevonden, niks te versturen voor:", payload.titel);
    return;
  }
  let gelukt = 0, mislukt = 0;
  await Promise.all(abonnementen.map(async (abo) => {
    try {
      await webpush.sendNotification(
        { endpoint: abo.endpoint, keys: { p256dh: abo.p256dh, auth: abo.auth } },
        JSON.stringify(payload)
      );
      gelukt++;
    } catch (e) {
      mislukt++;
      // Altijd loggen, ook als het geen 404/410 is — anders faalt dit onzichtbaar.
      console.error(`verstuurAanAllen: versturen mislukt voor profiel ${abo.profiel} (status ${e.statusCode || "?"}):`, e.body || e.message || e);
      // 404/410 = abonnement niet meer geldig (bv. app opnieuw geïnstalleerd) -> opruimen
      if (e.statusCode === 404 || e.statusCode === 410) {
        await db.from("push_subscriptions").delete().eq("endpoint", abo.endpoint);
        console.log(`verstuurAanAllen: verlopen abonnement van profiel ${abo.profiel} opgeruimd.`);
      }
    }
  }));
  console.log(`verstuurAanAllen: "${payload.titel}" -> ${gelukt} gelukt, ${mislukt} mislukt (van ${abonnementen.length} abonnement(en)).`);
}

function nogOpenDitWeekend(taken) {
  return (taken || []).filter(t => t.dit_weekend && !t.voltooid);
}

async function magVersturen(db, sleutel) {
  const { error } = await db.from("verzonden_herinneringen").insert({ sleutel });
  if (error) {
    // Dit kan twee dingen betekenen: (a) deze sleutel is al verstuurd (unique
    // constraint, normaal en verwacht), of (b) een echte DB-fout (tabel mist,
    // RLS geblokkeerd, etc) — log 'm zodat dat verschil zichtbaar is.
    console.log(`magVersturen("${sleutel}"): niet verstuurd — ${error.message} (code ${error.code || "?"})`);
  }
  return !error; // insert faalt (unique constraint) als 'ie al verstuurd is
}

exports.handler = async () => {
  const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
  const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
  const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:info@example.com";

  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.error("Ontbrekende VAPID-omgevingsvariabelen voor stuur-herinneringen.");
    return { statusCode: 500, body: "Missing env vars" };
  }

  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const db = createClient(SUPABASE_URL, SUPABASE_KEY);

  const { weekdag, datum, uur } = amsterdamNu();
  console.log(`stuur-herinneringen: draait op ${weekdag} ${datum} ${uur}:00 (Europe/Amsterdam).`);

  const { data: taken, error } = await db.from("taken").select("*");
  if (error) { console.error(error); return { statusCode: 500, body: "Kon taken niet laden" }; }

  if (weekdag === "Fri" && (uur === 9 || uur === 20)) {
    const nogTePlannen = (taken || []).filter(heeftWeekendplanningNodig);
    const slot = uur === 9 ? "ochtend" : "avond";
    const sleutel = `weekend-${slot}-${datum}`;
    if (nogTePlannen.length > 0 && await magVersturen(db, sleutel)) {
      await verstuurAanAllen(db, uur === 9 ? {
        titel: "Plan je weekend 🗓️",
        body: `${nogTePlannen.length} ${nogTePlannen.length === 1 ? "taak wacht" : "taken wachten"} op een plek dit weekend. Je hebt tot 20:00 vanavond.`,
        type: "weekendplanning", tag: "weekend-ochtend"
      } : {
        titel: "Weekendplanning nog niet rond ⏰",
        body: `Nog ${nogTePlannen.length} ${nogTePlannen.length === 1 ? "taak" : "taken"} niet ingepland voor dit weekend.`,
        type: "weekendplanning", tag: "weekend-avond"
      });
    }
    return { statusCode: 200, body: "OK" };
  }

  if (weekdag === "Sat" && uur === 20) {
    const sleutel = `weekend-zaterdag-${datum}`;
    const open = nogOpenDitWeekend(taken);
    if (await magVersturen(db, sleutel)) {
      await verstuurAanAllen(db, {
        titel: "Hoe gaat het weekend? 🛠️",
        body: open.length > 0
          ? `Nog ${open.length} ${open.length === 1 ? "taak" : "taken"} te gaan dit weekend. Denk je er nog aan?`
          : "Niks meer open voor dit weekend — mooi bezig!",
        type: "weekendplanning", tag: "weekend-zaterdag"
      });
    }
    return { statusCode: 200, body: "OK" };
  }

  if (weekdag === "Sun" && uur === 19) {
    const sleutel = `weekend-zondag-${datum}`;
    const open = nogOpenDitWeekend(taken);
    if (await magVersturen(db, sleutel)) {
      await verstuurAanAllen(db, {
        titel: open.length > 0 ? "Weekend bijna om ⏳" : "Weekend geklaard! 🎉",
        body: open.length > 0
          ? `Nog ${open.length} ${open.length === 1 ? "taak" : "taken"} niet afgerond. Nog iets doen, of het weekend afsluiten?`
          : "Alle weekendtaken zijn afgerond. Wil je het weekend afsluiten?",
        type: "weekendplanning", tag: "weekend-zondag"
      });
    }
    return { statusCode: 200, body: "OK" };
  }

  return { statusCode: 200, body: "Geen van de vaste momenten, niks te doen." };
};
