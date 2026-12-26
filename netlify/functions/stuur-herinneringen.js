/* Netlify Scheduled Function — draait elk uur ("0 * * * *" in netlify.toml).
   Rekent zelf de actuele Europe/Amsterdam-tijd uit (geen tijdzone-gevoelige
   cron-syntax nodig, dus geen gedoe met de overgang naar/uit zomertijd) en
   verstuurt op vrijdagochtend 9:00 een "plan je weekend"-pushmelding, en op
   vrijdagavond 20:00 een herinnering als de planning dan nog niet rond is.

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
  if (error || !abonnementen) return;
  await Promise.all(abonnementen.map(async (abo) => {
    try {
      await webpush.sendNotification(
        { endpoint: abo.endpoint, keys: { p256dh: abo.p256dh, auth: abo.auth } },
        JSON.stringify(payload)
      );
    } catch (e) {
      // 404/410 = abonnement niet meer geldig (bv. app opnieuw geïnstalleerd) -> opruimen
      if (e.statusCode === 404 || e.statusCode === 410) {
        await db.from("push_subscriptions").delete().eq("endpoint", abo.endpoint);
      }
    }
  }));
}

async function magVersturen(db, sleutel) {
  const { error } = await db.from("verzonden_herinneringen").insert({ sleutel });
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
  if (weekdag !== "Fri") return { statusCode: 200, body: "Geen vrijdag, niks te doen." };

  const isOchtend = uur === 9;
  const isAvond = uur === 20;
  if (!isOchtend && !isAvond) return { statusCode: 200, body: "Niet 9:00 of 20:00 Amsterdam-tijd." };

  const { data: taken, error } = await db.from("taken").select("*");
  if (error) { console.error(error); return { statusCode: 500, body: "Kon taken niet laden" }; }
  const nogTePlannen = (taken || []).filter(heeftWeekendplanningNodig);

  if (isOchtend) {
    const sleutel = `weekend-ochtend-${datum}`;
    if (nogTePlannen.length > 0 && await magVersturen(db, sleutel)) {
      await verstuurAanAllen(db, {
        titel: "Plan je weekend 🗓️",
        body: `${nogTePlannen.length} ${nogTePlannen.length === 1 ? "taak wacht" : "taken wachten"} op een plek dit weekend. Je hebt tot 20:00 vanavond.`,
        type: "weekendplanning",
        tag: "weekend-ochtend"
      });
    }
  } else if (isAvond) {
    const sleutel = `weekend-avond-${datum}`;
    if (nogTePlannen.length > 0 && await magVersturen(db, sleutel)) {
      await verstuurAanAllen(db, {
        titel: "Weekendplanning nog niet rond ⏰",
        body: `Nog ${nogTePlannen.length} ${nogTePlannen.length === 1 ? "taak" : "taken"} niet ingepland voor dit weekend.`,
        type: "weekendplanning",
        tag: "weekend-avond"
      });
    }
  }

  return { statusCode: 200, body: "OK" };
};
