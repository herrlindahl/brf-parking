# Parkering · Brf Strandudden

Webbapp för föreningens parkeringar på **https://parkering.strandudden.app**.
Körs helt på Cloudflare: en Worker (API, `src/index.ts`) och en D1-databas (SQLite) som också serverar de statiska filerna i `public/`.

## Funktioner

**Medlem**
- Se sin parkeringsplats, eller sin plats i kön.
- Låna ut sin plats under en period (från–till och med), med ett valfritt meddelande.
- Se vem som bokat platsen (namn, telefon, regnr) och avboka vid behov.
- Boka grannars utlånade platser. Telefonnummer och registreringsnummer krävs.
- Ändra namn, telefon och lösenord.

**Admin** (fliken Admin)
- **Platser:** lägg upp platser (t.ex. `1-40, G1-G5, 45`), ändra nummer/beskrivning och koppla en innehavare.
- **Medlemmar:** lägg till medlemmar, få en inbjudningslänk (gäller 14 dagar), skapa länk för nytt lösenord, ändra roll och ta bort.
- **Kö:** ställ medlemmar i kö, ändra ordning, ta bort och tilldela en ledig plats (medlemmen och andra i samma lägenhet lämnar då kön automatiskt).
- **En plats per lägenhet:**
  - Medlemmar med samma lägenhetsnummer räknas som ett hushåll. Stora/små bokstäver och mellanslag spelar ingen roll.
  - Ett hushåll kan ha en plats och en köplats. Har lägenheten redan en plats kan ingen mer i lägenheten ställas i kön.
  - **Extra plats:** när kön är tom kan admin tilldela en lägenhet en extra plats direkt under Platser, så att alla platser kan hyras ut. Det noteras i loggen.
  - När någon står i kön igen visar köfliken vilka lägenheter som har mer än en plats.
  - En plats kan alltid flyttas mellan personer i samma lägenhet.
  - Medlemmar utan lägenhet räknas var för sig.

**Tillgänglighet** (samma modell som Storudden Online)
- Varje användare väljer under Profil → *Visning och tillgänglighet*:
  - **Textstorlek:** Normal, Stor eller Extra stor (100, 125 eller 150 %)
  - **Färgtema:** Som telefonen, Ljust, Mörkt eller Hög kontrast
  - **Visning:** Luftig eller Kompakt
- Valen sparas på kontot och följer med mellan enheter. Telefonens egen textstorlek och zoom gäller också.
- All text klarar WCAG AAA-kontrast (7:1) i alla teman. Kontrolleras med `npm run test:contrast`.
- Det finns tydliga fokusmarkeringar och klickytor på minst 44 px. Rörelser stängs av när telefonen ber om mindre rörelse. Det finns en skip-länk, och skärmläsare får rätt rubriker och etiketter.
- Layouten klarar extra stor text utan att sidan behöver scrollas i sidled.

**Profil:** medlemmen ser sin lägenhet, e-post och parkering men kan bara ändra namn och telefon. Resten ändras av admin, och servern ignorerar försök att ändra något annat.

Inloggning sker med e-post och lösenord. Inga mejl skickas från appen. Admin skickar inbjudningslänken själv, via SMS eller mejl (knappen "Dela" på mobilen).

## Händelselogg

- **Vad loggas:**
  - Inloggningar, även misslyckade och spärrade konton.
  - Utlåning och bokningar.
  - Ändringar av medlemmar, platser och kön.
  - Försök att göra något man saknar behörighet till.
- **Vad som sparas:** tid, vem och vad. IP-adress sparas bara för inloggningshändelser. Telefonnummer sparas inte.
- **Var den syns:** admin ser loggen under *Admin → Logg* och kan filtrera och söka.
- **Loggen kan inte ändras:**
  - Det finns inget API för att ändra eller ta bort poster.
  - Databasen har spärrar (triggers) mot ändringar, och mot borttagning av poster yngre än 45 dagar.
- **Rensning:** ett schemalagt jobb tar bort poster äldre än 45 dagar varje natt.
- **Undantag:** den som har åtkomst till Cloudflare-kontot kan fortfarande ändra databasen direkt.

## Personuppgifter (GDPR)

- **Lagringsplats:**
  - Databasen `brf-parking-eu` är skapad med D1-jurisdiktionen `eu`, så den körs och lagras bara inom EU.
  - Jurisdiktionen kan inte ändras i efterhand.
  - Cloudflare krypterar lagrad data på disknivå, och all trafik går över TLS.
- **Kryptering i appen:**
  - Telefonnummer, på medlemmar och bokningar, och lägenhet lagras krypterade med AES-256-GCM (`src/fields.ts`).
  - Nyckeln är hemligheten `DATA_KEY` i Cloudflare. **Förvaras den inte säkert går datan inte att läsa om nyckeln försvinner.** Spara den i föreningens lösenordshanterare.
  - Lägenheter jämförs med en HMAC-nyckel (`apartment_key`), så att regeln om en plats per lägenhet fungerar utan klartext.
  - Lösenord lagras som saltade PBKDF2-SHA256-hashar med 100 000 varv, det högsta Workers tillåter.
  - Namn, e-post och regnummer lagras okrypterade: e-post behövs för inloggning, och regnummer behövs för sökning i loggen.
- **Lagringstid:** ett nattligt jobb (`scheduled` i `src/index.ts`) rensar:
  - bokningar och utlåningar som avslutades för mer än 90 dagar sedan, med telefon och regnummer,
  - loggposter äldre än 45 dagar,
  - utgångna sessioner och engångslänkar.
- **Personuppgiftsbiträden:** Cloudflare (drift och databas) och Resend (e-post).

## Säkerhet

- **Inloggning:**
  - Lösenord hashas med PBKDF2 och salt.
  - Sessionscookien `__Host-session` har HttpOnly, Secure och SameSite=Lax. Sessionen lagras hashad.
  - Byte av lösenord loggar ut alla andra enheter.
- **Gissning av lösenord:**
  - Högst 10 inloggningsförsök per minut och IP-adress.
  - Kontot spärras i 15 minuter efter 10 fel. Spärren hävs om användaren väljer nytt lösenord via länk.
  - Svarstiden är densamma oavsett om adressen finns eller inte.
- **Engångslänkar:** inbjudan gäller 14 dagar. "Glömt lösenordet?" gäller 2 timmar, och länk från admin 24 timmar. Länkarna lagras hashade och använder alltid den fasta adressen `APP_ORIGIN`, aldrig request-headers.
- **API:**
  - CSRF-skydd: exakt `application/json` och kontroll av `Origin`.
  - Behörighet kontrolleras i varje anrop.
  - Alla SQL-frågor är parametriserade.
  - API-svar cachas inte.
- **Begränsningar:**
  - Hastighetsgräns på mejl, bokningar och utlåning.
  - Högst 5 kommande bokningar per person.
  - Namn får inte innehålla länkar eller adresser.
- **Webbläsaren:**
  - Strikt CSP utan inline-skript (`public/_headers`).
  - HSTS, skydd mot inramning, nosniff och `Referrer-Policy: no-referrer`.
  - Cloudflare-zonen tvingar HTTPS och minst TLS 1.2.
- **Utrullning:**
  - Deploy-tokenen finns bara i stegen för migrering och deploy.
  - Beroenden installeras utan installationsskript.
  - Actions är låsta till exakta commits.

## Driftsättning (första gången)

```sh
npm install
npx wrangler login

# 1. Skapa databasen och klistra in database_id i wrangler.jsonc
npx wrangler d1 create brf-parking

# 2. Skapa tabellerna
npm run db:migrate:remote

# 3. Sätt en hemlig installationskod (används en gång för att skapa första admin)
npx wrangler secret put SETUP_TOKEN

# 4. Publicera. Domänen parkering.strandudden.app kopplas automatiskt
#    eftersom zonen strandudden.app ligger i samma Cloudflare-konto.
npm run deploy
```

Öppna sedan https://parkering.strandudden.app och skapa första administratören med installationskoden.
Efter det går det inte att köra installationen igen.

## Uppdatera

**Automatiskt:** varje push till `master` rullas ut av GitHub Actions (`.github/workflows/deploy.yml`):
typkontroll, kontrasttest, D1-migreringar, `wrangler deploy` och en kontroll att sajten svarar.
Två utrullningar körs aldrig samtidigt. Workflowen kan också startas för hand under Actions → Deploy.

GitHub-secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
Worker-secrets (sätts en gång med `npx wrangler secret put <NAMN>`): `SETUP_TOKEN`, `RESEND_API_KEY`.

**För hand** (kräver Cloudflare-nycklarna i `.env` eller `npx wrangler login`):

```sh
npm run db:migrate:remote      # om nya filer lagts i migrations/
npm run deploy
```

## Lokal utveckling

`.dev.vars` behöver `DATA_KEY`. Skapa en med `openssl rand -base64 32`.


```sh
npm install
npm run db:migrate:local
npm run dev                    # http://localhost:8787, installationskod: lokal-test (.dev.vars)
```

## Backup

```sh
npx wrangler d1 export brf-parking-eu --remote --output backup.sql
```
D1 har dessutom inbyggd Time Travel (återställning upp till 30 dagar bakåt).
