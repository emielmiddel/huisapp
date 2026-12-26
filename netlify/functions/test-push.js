/* Losse, GEWONE (niet-geplande) functie, alleen om vanuit de app een losse
   test-pushmelding te kunnen versturen. Netlify blokkeert directe aanroepen
   van functies die in netlify.toml een "schedule" hebben (zoals
   stuur-herinneringen.js) — vandaar deze aparte functie, die geen schema
   heeft en dus wél gewoon via een knop in de app aan te roepen is. */
const webpush = require("web-push");
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = "https://ohrbwqfatksamldgjimj.supabase.co";
const SUPABASE_KEY = "sb_publishable_NaQ8FBOQLQFc6qhIYRN4vw_zeO5YmDN";

exports.handler = async () => {
  const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
  const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
  const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:info@example.com";

  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return { statusCode: 500, body: "Ontbrekende VAPID-omgevingsvariabelen." };
  }

  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const db = createClient(SUPABASE_URL, SUPABASE_KEY);

  const { data: abonnementen, error } = await db.from("push_subscriptions").select("*");
  if (error) return { statusCode: 500, body: "Kon abonnementen niet laden: " + error.message };
  if (!abonnementen || abonnementen.length === 0) {
    return { statusCode: 200, body: "Geen pushabonnementen gevonden — is pushmeldingen aanzetten gelukt op dit toestel?" };
  }

  const payload = JSON.stringify({
    titel: "Test-pushmelding ✅",
    body: "Als je dit ziet werkt de pushmelding-koppeling van de huisapp.",
    type: "test",
    tag: "huisapp-test-" + Date.now()
  });

  const resultaten = await Promise.allSettled(abonnementen.map(abo =>
    webpush.sendNotification({ endpoint: abo.endpoint, keys: { p256dh: abo.p256dh, auth: abo.auth } }, payload)
  ));
  const gelukt = resultaten.filter(r => r.status === "fulfilled").length;
  const mislukt = resultaten.length - gelukt;

  return { statusCode: 200, body: `Verstuurd naar ${gelukt} abonnement(en)${mislukt ? `, ${mislukt} mislukt` : ""}.` };
};
